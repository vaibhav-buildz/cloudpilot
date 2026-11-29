"""Run a sequential exploratory sensitivity study from explicit JSON configurations."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from app.routes.simulate import SimulateRequest
from app.workload_limits import EXTENDED_MAX_SERVICES, EXTENDED_MAX_STEPS


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("configurations", type=Path, help="JSON array of synthetic configurations")
    parser.add_argument("output", type=Path, help="New JSON Lines file for completed runs")
    args = parser.parse_args()
    with args.configurations.open(encoding="utf-8") as source:
        raw = json.load(source)
    if not isinstance(raw, list) or not raw:
        parser.error("Supply a non-empty JSON array of configurations.")
    jobs = [SimulateRequest.model_validate(item) for item in raw]
    for job in jobs:
        if job.mode == "extended-v1" and (
            job.n_services > EXTENDED_MAX_SERVICES or job.n_steps > EXTENDED_MAX_STEPS
        ):
            parser.error("Extended workloads must fit the existing offline protocol limits.")

    from app.engine.extended import run_extended
    from app.engine.runner import run_experiment

    with args.output.open("x", encoding="utf-8") as output:
        for index, job in enumerate(jobs, 1):
            print(f"Running configuration {index}/{len(jobs)}", flush=True)
            engine = run_extended if job.mode == "extended-v1" else run_experiment
            result = engine(
                **job.model_dump(exclude={"mode"}, exclude_none=True),
                include_validation_metrics=True,
            )
            output.write(
                json.dumps(
                    {"exploratory": True, "mode": job.mode, "result": result}, allow_nan=False
                )
                + "\n"
            )
            output.flush()


if __name__ == "__main__":
    main()
