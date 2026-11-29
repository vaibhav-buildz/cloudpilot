"""Master experiment runner executing TIME and SERVICE benchmark pipelines."""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

import numpy as np

from app.engine.baselines import (
    compute_ewma_series,
    compute_rolling_max_48,
    compute_rolling_p99,
    compute_static_allocation,
    tune_ewma,
)
from app.engine.bootstrap import paired_bootstrap_test
from app.engine.diagnostics import MAX_POINTS, MAX_SERVICES, describe_workload, sample_indices
from app.engine.evaluate import EvaluationMetrics, compute_metrics
from app.engine.features import (
    MIN_HISTORY_REQUIRED,
    MIN_WORKLOAD_SERVICES,
    MIN_WORKLOAD_STEPS,
    TIME_TRAIN_FRACTION,
    build_dataset,
)
from app.engine.generator import WorkloadData, generate_workload
from app.engine.margins import SelectedMargin, apply_margin, select_margin
from app.engine.models import fit_model, get_model_instances
from app.generator_settings import GeneratorSettings


def _check_deadline(deadline: float, stage_name: str) -> None:
    if time.time() > deadline:
        raise TimeoutError(f"Experiment exceeded execution deadline during '{stage_name}'.")


def run_split_pipeline(
    demand: np.ndarray,
    static_requests: np.ndarray,
    train_services: np.ndarray,
    val_services: np.ndarray,
    test_services: np.ndarray,
    train_start: int,
    train_end: int,
    val_start: int,
    val_end: int,
    test_start: int,
    test_end: int,
    target_violation: float,
    deadline: float,
    n_estimators_override: int | None = None,
    include_diagnostics: bool = False,
    observe_allocations: Callable[[str, np.ndarray, np.ndarray, np.ndarray], None] | None = None,
    rf_jobs: int = -1,
    include_service_metrics: bool = True,
    fit_seconds: dict[str, float] | None = None,
    include_validation_metrics: bool = False,
) -> dict[str, Any]:
    """Execute feature generation, training, validation margin tuning, and test evaluation.

    Guarantees canonical layout:
      All arrays adhere to (n_services, n_steps) layout. Flattened arrays follow
      service-major (service_idx, time_idx) order identical across demand, static,
      predictions, and allocations.
    """
    _check_deadline(deadline, "feature building")

    train_services = np.asarray(train_services, dtype=int)
    val_services = np.asarray(val_services, dtype=int)
    test_services = np.asarray(test_services, dtype=int)

    n_val_steps = val_end - val_start
    n_test_steps = test_end - test_start

    # 1. Build canonical train / val / test datasets
    X_train, y_train, _, _ = build_dataset(demand, train_start, train_end, train_services)
    X_val, y_val, _, _ = build_dataset(demand, val_start, val_end, val_services)
    X_test, y_test, srv_test, t_test = build_dataset(demand, test_start, test_end, test_services)

    static_val_flat = compute_static_allocation(n_val_steps, static_requests, val_services).reshape(
        -1
    )
    static_test_flat = compute_static_allocation(
        n_test_steps, static_requests, test_services
    ).reshape(-1)

    # 2. Evaluate Baselines on Validation Split
    _check_deadline(deadline, "baseline tuning")

    baseline_val_preds: dict[str, np.ndarray] = {
        "static": static_val_flat,
        "rolling_max_48": compute_rolling_max_48(
            demand, val_start, val_end, val_services
        ).flatten(),
        "rolling_p99": compute_rolling_p99(demand, val_start, val_end, val_services).flatten(),
    }

    best_alpha, ewma_val_margin = tune_ewma(
        demand, val_start, val_end, static_val_flat, target_violation, val_services
    )
    baseline_val_preds["ewma"] = compute_ewma_series(
        demand, best_alpha, val_start, val_end, val_services
    ).flatten()

    # Determine baseline margins and evaluate validation feasibility
    val_margins: dict[str, SelectedMargin | None] = {}
    val_metrics: dict[str, EvaluationMetrics] = {}

    for name in ["static", "rolling_max_48", "rolling_p99"]:
        preds = baseline_val_preds[name]
        if name == "static":
            margin = SelectedMargin("multiplicative", 1.00)
        else:
            margin = select_margin(y_val, preds, target_violation, static_val_flat)
        val_margins[name] = margin

        if margin is not None:
            alloc = apply_margin(preds, margin.margin_type, margin.margin_value, static_val_flat)
            val_m = compute_metrics(
                demand=y_val,
                allocation=alloc,
                static_requests=static_val_flat,
                target_violation=target_violation,
            )
            val_metrics[name] = val_m
        else:
            val_metrics[name] = compute_metrics(
                demand=y_val,
                allocation=preds,
                static_requests=static_val_flat,
                target_violation=target_violation,
                is_feasible=False,
            )

    val_margins["ewma"] = ewma_val_margin
    if ewma_val_margin is not None:
        ewma_alloc = apply_margin(
            baseline_val_preds["ewma"],
            ewma_val_margin.margin_type,
            ewma_val_margin.margin_value,
            static_val_flat,
        )
        val_metrics["ewma"] = compute_metrics(
            demand=y_val,
            allocation=ewma_alloc,
            static_requests=static_val_flat,
            target_violation=target_violation,
        )
    else:
        val_metrics["ewma"] = compute_metrics(
            demand=y_val,
            allocation=baseline_val_preds["ewma"],
            static_requests=static_val_flat,
            target_violation=target_violation,
            is_feasible=False,
        )

    # Comparator Selection (Rule D5):
    # Feasible baseline with highest validation savings.
    # If no baseline is validation-feasible, fallback to static and record
    # comparator_is_feasible=False.
    feasible_baselines = [
        name for name, m in val_metrics.items() if m.is_feasible and val_margins[name] is not None
    ]
    if feasible_baselines:
        comparator_name = max(feasible_baselines, key=lambda n: val_metrics[n].savings)
        comparator_is_feasible = True
    else:
        comparator_name = "static"
        comparator_is_feasible = False

    # 3. Fit ML Models & Select Validation Margins
    _check_deadline(deadline, "model training")
    models = get_model_instances(n_estimators_override=n_estimators_override, rf_jobs=rf_jobs)
    test_preds: dict[str, np.ndarray] = {}
    model_val_preds: dict[str, np.ndarray] = {}

    for name, model in models.items():
        _check_deadline(deadline, f"training {name}")
        if fit_seconds is not None:
            fit_started = time.perf_counter()
        fit_model(model, X_train, y_train)
        if fit_seconds is not None:
            fit_seconds[name] = fit_seconds.get(name, 0.0) + time.perf_counter() - fit_started

        # Validation prediction & margin tuning
        pred_val = model.predict(X_val)
        if observe_allocations is not None:
            pred_val = np.maximum(pred_val, 0.0)
        if observe_allocations is not None or include_validation_metrics:
            model_val_preds[name] = pred_val
        allow_zero = name == "GBR_q95"
        val_margins[name] = select_margin(
            y_val_actual=y_val,
            y_val_pred=pred_val,
            target_violation=target_violation,
            static_val=static_val_flat,
            allow_zero_margin=allow_zero,
        )

        # Test prediction (canonical service-major ordering)
        test_preds[name] = model.predict(X_test)

    # 4. Compute Test Predictions for Baselines
    baseline_test_preds: dict[str, np.ndarray] = {
        "static": static_test_flat,
        "rolling_max_48": compute_rolling_max_48(
            demand, test_start, test_end, test_services
        ).flatten(),
        "rolling_p99": compute_rolling_p99(demand, test_start, test_end, test_services).flatten(),
        "ewma": compute_ewma_series(
            demand, best_alpha, test_start, test_end, test_services
        ).flatten(),
    }
    test_preds.update(baseline_test_preds)

    # 5. Evaluate all methods on Test Split over identical rows
    _check_deadline(deadline, "test evaluation")
    test_results: dict[str, dict[str, Any]] = {}
    trace_rows = []
    if include_diagnostics:
        offsets = sample_indices(n_test_steps, MAX_POINTS)
        for index in sample_indices(len(test_services), MAX_SERVICES):
            rows = index * n_test_steps + offsets
            trace_rows.append(
                (
                    rows,
                    {
                        "service_index": int(test_services[index]),
                        "steps": t_test[rows].tolist(),
                        "actual": y_test[rows].tolist(),
                        "static_capacity": float(static_test_flat[rows[0]]),
                        "methods": {},
                    },
                )
            )

    for name in list(models.keys()) + ["static", "rolling_max_48", "rolling_p99", "ewma"]:
        preds = test_preds[name]
        margin = val_margins.get(name)

        # Validation-determined feasibility
        if name == "static":
            model_val_feasible = val_metrics["static"].is_feasible
        else:
            model_val_feasible = margin is not None

        if margin is not None:
            allocation_input = np.maximum(preds, 0.0) if observe_allocations else preds
            alloc = apply_margin(
                allocation_input, margin.margin_type, margin.margin_value, static_test_flat
            )
            if observe_allocations is not None or include_validation_metrics:
                val_preds = model_val_preds[name] if name in models else baseline_val_preds[name]
                val_alloc = apply_margin(
                    val_preds, margin.margin_type, margin.margin_value, static_val_flat
                )
            if observe_allocations is not None:
                observe_allocations(name, y_val > val_alloc, y_test > alloc, alloc)
        else:
            alloc = preds

        metrics = compute_metrics(
            demand=y_test,
            allocation=alloc,
            static_requests=static_test_flat,
            target_violation=target_violation,
            predictions=preds,
            service_indices=srv_test if include_service_metrics else None,
            time_indices=t_test,
            is_feasible=model_val_feasible,
        )

        test_results[name] = {
            "violation_rate": metrics.violation_rate,
            "savings": metrics.savings if model_val_feasible else 0.0,
            "utilization": metrics.utilization if model_val_feasible else 0.0,
            "wastage": metrics.wastage if model_val_feasible else 0.0,
            "is_feasible": metrics.is_feasible,  # strictly validation-determined
            "mae": metrics.mae,
            "rmse": metrics.rmse,
            "mse": metrics.mse,
            "margin_type": margin.margin_type if margin else None,
            "margin_value": margin.margin_value if margin else None,
        }
        if include_validation_metrics and margin is not None:
            test_results[name]["validation"] = {
                "violation_rate": float(np.mean(y_val > val_alloc)),
                "savings": float(1.0 - val_alloc.sum() / static_val_flat.sum())
                if static_val_flat.sum() > 0
                else 0.0,
            }
        if include_service_metrics:
            test_results[name].update(
                per_service_sum_a=metrics.per_service_sum_a,
                per_service_sum_static=metrics.per_service_sum_static,
                per_service_sum_demand=metrics.per_service_sum_demand,
                per_service_savings=metrics.per_service_savings,
            )
        for rows, trace in trace_rows:
            trace["methods"][name] = {
                "predicted": preds[rows].tolist() if name != "static" else None,
                "allocated": alloc[rows].tolist() if model_val_feasible else None,
            }

    return {
        "comparator": comparator_name,
        "comparator_is_feasible": comparator_is_feasible,
        "methods": test_results,
        **({"traces": [trace for _, trace in trace_rows]} if include_diagnostics else {}),
    }


def run_experiment(
    seed: int = 42,
    n_services: int = 12,
    n_steps: int = 1000,
    target_violation: float = 0.01,
    timeout_seconds: float = 60.0,
    workload: WorkloadData | None = None,
    n_estimators_override: int | None = None,
    include_diagnostics: bool = False,
    rf_jobs: int = -1,
    generator_settings: dict | None = None,
    include_validation_metrics: bool = False,
) -> dict[str, Any]:
    """Execute complete CloudPilot benchmark across TIME and SERVICE splits."""
    start_time = time.time()
    deadline = start_time + timeout_seconds

    if workload is None:
        settings = (
            GeneratorSettings.model_validate(generator_settings) if generator_settings else None
        )
        workload = generate_workload(seed, n_services, n_steps, settings)

    demand = workload.demand
    static_requests = workload.static_requests
    total_services, total_steps = demand.shape

    if total_steps < MIN_WORKLOAD_STEPS:
        raise ValueError(
            f"Workload steps ({total_steps}) too short. Must be at least {MIN_WORKLOAD_STEPS}."
        )
    if total_services < MIN_WORKLOAD_SERVICES:
        raise ValueError(f"Workload must contain at least {MIN_WORKLOAD_SERVICES} services.")

    # -------------------------------------------------------------
    # 1. TIME SPLIT: Train (60%), Validation (15%), Test (25%)
    # -------------------------------------------------------------
    _check_deadline(deadline, "TIME split")
    train_end = int(TIME_TRAIN_FRACTION * total_steps)
    val_end = int(0.75 * total_steps)
    test_end = total_steps

    all_services = np.arange(total_services)

    time_split_res = run_split_pipeline(
        demand=demand,
        static_requests=static_requests,
        train_services=all_services,
        val_services=all_services,
        test_services=all_services,
        train_start=MIN_HISTORY_REQUIRED,
        train_end=train_end,
        val_start=train_end,
        val_end=val_end,
        test_start=val_end,
        test_end=test_end,
        target_violation=target_violation,
        deadline=deadline,
        n_estimators_override=n_estimators_override,
        include_diagnostics=include_diagnostics,
        include_validation_metrics=include_validation_metrics,
        rf_jobs=rf_jobs,
    )

    # Hypothesis 1: GBR_q95 vs Comparator on TIME split
    comparator_time = time_split_res["comparator"]
    comp_time_feasible = time_split_res["comparator_is_feasible"]
    gbr_time = time_split_res["methods"]["GBR_q95"]
    comp_time = time_split_res["methods"][comparator_time]

    # Real paired bootstrap with no placeholder fallbacks
    boot_h1 = paired_bootstrap_test(
        sum_a=gbr_time["per_service_sum_a"],
        sum_b=comp_time["per_service_sum_a"],
        sum_static=gbr_time["per_service_sum_static"],
        seed=42,
    )

    if not gbr_time["is_feasible"]:
        h1_verdict = "NOT_SUPPORTED (infeasible on validation)"
    else:
        h1_verdict = "SUPPORTED" if boot_h1.ci_lower > 0.0 else "NOT_SUPPORTED"

    if not comp_time_feasible:
        h1_verdict += " (vs infeasible comparator)"

    # -------------------------------------------------------------
    # 2. SERVICE SPLIT: Train (60%), Validation (15%), Test (25%)
    # -------------------------------------------------------------
    _check_deadline(deadline, "SERVICE split")
    n_train_srv = max(1, int(0.60 * total_services))
    n_val_srv = max(1, int(0.15 * total_services))
    train_srv = all_services[:n_train_srv]
    val_srv = all_services[n_train_srv : n_train_srv + n_val_srv]
    test_srv = all_services[n_train_srv + n_val_srv :]

    service_split_res = run_split_pipeline(
        demand=demand,
        static_requests=static_requests,
        train_services=train_srv,
        val_services=val_srv,
        test_services=test_srv,
        train_start=MIN_HISTORY_REQUIRED,
        train_end=total_steps,
        val_start=MIN_HISTORY_REQUIRED,
        val_end=total_steps,
        test_start=MIN_HISTORY_REQUIRED,
        test_end=total_steps,
        target_violation=target_violation,
        deadline=deadline,
        n_estimators_override=n_estimators_override,
        include_diagnostics=include_diagnostics,
        include_validation_metrics=include_validation_metrics,
        rf_jobs=rf_jobs,
    )

    # Hypothesis 2: Non-inferiority of GBR_q95 vs Comparator on SERVICE split within -1.0 pp
    comparator_srv = service_split_res["comparator"]
    comp_srv_feasible = service_split_res["comparator_is_feasible"]
    gbr_srv = service_split_res["methods"]["GBR_q95"]
    comp_srv = service_split_res["methods"][comparator_srv]

    boot_h2 = paired_bootstrap_test(
        sum_a=gbr_srv["per_service_sum_a"],
        sum_b=comp_srv["per_service_sum_a"],
        sum_static=gbr_srv["per_service_sum_static"],
        seed=42,
    )

    if not gbr_srv["is_feasible"]:
        h2_verdict = "NOT_SUPPORTED (infeasible on validation)"
    else:
        # Non-inferiority threshold: -1.0 pp (-0.01 in fractions)
        h2_verdict = "SUPPORTED" if boot_h2.ci_lower > -0.01 else "NOT_SUPPORTED"

    if not comp_srv_feasible:
        h2_verdict += " (vs infeasible comparator)"

    # Hypothesis 3: Feasibility (test pooled violation <= 1.5% on both splits)
    v_time = gbr_time["violation_rate"]
    v_srv = gbr_srv["violation_rate"]
    h3_supported = (v_time <= 0.015) and (v_srv <= 0.015)
    h3_verdict = "SUPPORTED" if h3_supported else "NOT_SUPPORTED"

    diagnostics = {}
    if include_diagnostics:
        _check_deadline(deadline, "workload diagnostics")
        diagnostics["workload_analysis"] = describe_workload(demand)
        _check_deadline(deadline, "workload diagnostics")
    elapsed_seconds = round(time.time() - start_time, 2)

    return {
        **diagnostics,
        "disclaimer": (
            "Results describe synthetic or uploaded workload data within the discrete simulation "
            "engine and do not model physical cloud infrastructure."
        ),
        "execution_time_seconds": elapsed_seconds,
        "parameters": {
            "seed": seed,
            "n_services": total_services,
            "n_steps": total_steps,
            "target_violation": target_violation,
            **(
                {"generator_settings": generator_settings, "generator_version": "custom-v1"}
                if generator_settings is not None
                else {}
            ),
        },
        "time_split": {
            **time_split_res,
            "h1": {
                "hypothesis": "H1: GBR_q95 has higher test savings than Comparator on TIME split",
                "verdict": h1_verdict,
                "estimate": boot_h1.estimate,
                "ci_lower": boot_h1.ci_lower,
                "ci_upper": boot_h1.ci_upper,
                "p_value": boot_h1.p_value,
            },
        },
        "service_split": {
            **service_split_res,
            "h2": {
                "hypothesis": (
                    "H2: GBR_q95 non-inferior to Comparator within -1.0 pp on SERVICE split"
                ),
                "verdict": h2_verdict,
                "estimate": boot_h2.estimate,
                "ci_lower": boot_h2.ci_lower,
                "ci_upper": boot_h2.ci_upper,
                "p_value": boot_h2.p_value,
            },
        },
        "h3": {
            "hypothesis": "H3: GBR_q95 test pooled violation <= 1.5% on both splits",
            "verdict": h3_verdict,
            "test_violation_time": v_time,
            "test_violation_service": v_srv,
            "threshold": 0.015,
        },
    }
