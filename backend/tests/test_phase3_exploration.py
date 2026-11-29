"""Regression tests for opted-in Phase 3 behavior."""

from __future__ import annotations

from copy import deepcopy
from unittest.mock import patch

import numpy as np
import pytest
from threadpoolctl import threadpool_limits

from app.engine.extended import run_extended
from app.engine.generator import generate_workload
from app.engine.runner import run_experiment
from app.generator_settings import GeneratorSettings
from tests.conftest import TEST_VALID_KEY


@pytest.mark.parametrize(
    "settings",
    [{"intensity": 3}, {"burst_probability": -0.01}, {"burst_duration": 2.5}, {"typo": 1}],
)
def test_custom_workload_rejects_invalid_settings_before_admission(client, settings):
    with patch("app.simulation_process.SimulationProcesses.run") as runner:
        response = client.post(
            "/api/simulate",
            json={"generator_settings": settings},
            headers={"X-API-Key": TEST_VALID_KEY},
        )
    assert response.status_code == 422
    runner.assert_not_called()


def test_custom_generator_is_reproducible_and_changes_the_workload():
    settings = GeneratorSettings(intensity=1.5, burst_probability=0, trend=0.5)
    first = generate_workload(42, 3, 482, settings)
    second = generate_workload(42, 3, 482, settings)
    np.testing.assert_array_equal(first.demand, second.demand)
    np.testing.assert_array_equal(first.static_requests, second.static_requests)
    legacy = generate_workload(42, 3, 482)
    assert not np.array_equal(first.demand, legacy.demand)
    custom = run_experiment(
        n_services=3, n_steps=482, n_estimators_override=2, generator_settings=settings.model_dump()
    )
    assert custom["parameters"]["seed"] == 42
    assert custom["parameters"]["generator_version"] == "custom-v1"
    assert custom["parameters"]["generator_settings"] == settings.model_dump()


def test_custom_burst_probability_only_adds_burst_demand():
    quiet = generate_workload(42, 4, 600, GeneratorSettings(burst_probability=0)).demand
    busy = generate_workload(42, 4, 600, GeneratorSettings(burst_probability=0.04)).demand
    assert np.all(busy >= quiet)
    assert np.any(busy > quiet)


@pytest.mark.parametrize("engine", [run_experiment, run_extended])
def test_reporting_validation_metrics_does_not_change_legacy_results(engine):
    config = dict(n_services=3, n_steps=482, n_estimators_override=2, rf_jobs=1)
    with threadpool_limits(limits=1):
        baseline = engine(**config)
        result = engine(**config, include_validation_metrics=True)
    clean = deepcopy(result)
    for name in ("time_split", "service_split"):
        split = clean[name]
        resources = (split["cpu"], split["memory"]) if engine is run_extended else (split,)
        for resource in resources:
            assert resource["methods"]["static"]["validation"]["savings"] == pytest.approx(0)
            for method in resource["methods"].values():
                validation = method.pop("validation", None)
                if validation is not None:
                    assert 0 <= validation["violation_rate"] <= 1
    for data in (baseline, clean):
        data.pop("execution_time_seconds")
    assert baseline == clean


def test_csv_preview_runs_same_parser_without_persistence(client):
    headers = {"X-API-Key": TEST_VALID_KEY}
    before = client.get("/api/runs", headers=headers).json()
    rows = ["service_id,timestamp,cpu_demand"]
    rows.extend(f"svc-{i},{t:04},1" for i in range(3) for t in range(482))
    request = dict(headers=headers, data={"preview": "true"})
    response = client.post(
        "/api/simulate/csv", files={"file": ("fixture.csv", "\n".join(rows), "text/csv")}, **request
    )
    assert response.status_code == 200
    assert response.json() == {"compatible": True, "n_services": 3, "n_steps": 482}
    invalid = client.post(
        "/api/simulate/csv",
        files={"file": ("fixture.csv", "\n".join([*rows, rows[-1]]), "text/csv")},
        **request,
    )
    assert invalid.status_code == 422
    assert "Duplicate timestamp" in invalid.json()["detail"]
    assert client.get("/api/runs", headers=headers).json() == before
