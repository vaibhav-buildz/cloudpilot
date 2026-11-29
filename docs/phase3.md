# Exploratory analysis

Custom-v1 is an opt-in synthetic generator. Saved runs retain the seed and complete generator settings. A run without these settings uses the original generator. The original evaluation partitions, policies, model hyperparameters, scheduler and study artifacts still apply.

The Compare page reads saved details with the visitor session. It shows measurements for runs with different workloads and withholds direct differences when identical input cannot be confirmed. The sensitivity view can show descriptive differences when the workload changes. Changing a legacy seed or violation target preserves the legacy generator. Selecting intensity or burst probability switches the sweep to custom-v1 for every point.

The validation-based selector checks CPU feasibility and violation rates before ranking dynamic policies by validation capacity savings. Extended mode also checks memory and joint feasibility, then averages the CPU and memory validation savings fractions. A feasible static policy is the fallback. Historical results without the validation inputs show an unavailable recommendation.

History filters apply to the current page. CSV settings can be copied, but repeating a CSV run requires the original dataset. The upload preview reads at most 5 MiB and inspects up to 100,000 rows on the device. Optional server validation uses the same workload parser and admission limits as simulation and returns compatibility without training or writing a history row.

## Offline sensitivity

Create a JSON array containing synthetic configurations. Each object accepts the same parameters and optional generator settings as the simulation form. This example varies the target on the same trace.

```json
[
  {"mode": "extended-v1", "n_services": 3, "n_steps": 482, "seed": 42, "target_violation": 0.005},
  {"mode": "extended-v1", "n_services": 3, "n_steps": 482, "seed": 42, "target_violation": 0.02}
]
```

Run from `backend/` with the existing backend dependencies installed.

```sh
python -m app.offline_sensitivity configurations.json exploratory-results.jsonl
```

Runs execute sequentially. Every completed configuration is written to the new JSON Lines file so earlier results survive cancellation or a later failure. The command requires a new output filename and respects the existing extended offline protocol limits.
