# Exploratory analysis

Custom-v1 is an opt-in synthetic generator. Saved runs retain the seed and complete generator settings. A run without these settings uses the original generator. The original evaluation partitions, policies, model hyperparameters, scheduler and study artifacts still apply.

The Compare page reads saved details with the visitor session. It shows measurements for runs with different workloads and withholds direct differences when identical input cannot be confirmed. The sensitivity view can show descriptive differences when the workload changes. Changing a legacy seed or violation target preserves the legacy generator. Selecting intensity or burst probability switches the sweep to custom-v1 for every point.

The validation-based selector checks CPU feasibility and violation rates before ranking dynamic policies by validation capacity savings. Extended mode also checks memory and joint feasibility, then averages the CPU and memory validation savings fractions. A feasible static policy is the fallback. Historical results without the validation inputs show an unavailable recommendation.

History filters apply to the current page. CSV settings can be copied, but repeating a CSV run requires the original dataset. The upload preview reads at most 5 MiB and inspects up to 100,000 rows on the device. Optional server validation uses the same workload parser and admission limits as simulation and returns compatibility without training or writing a history row.

## Recovering a saved run

After a missing or interrupted response, click **Check for saved result**. The lookup reads the current visitor’s History. If it finds a completed run, **Open saved result** takes you to the saved details, where you can retry loading them or export them. The same recovery control is available after refreshing the tab. A missing lookup leaves the outcome unconfirmed. Use **Prepare a new run** when you intend to start a separate simulation.

The web client submits each simulation once. The API optionally accepts a UUID4 `Idempotency-Key` and `X-CloudPilot-Response: receipt`. A confirmed save returns a compact receipt. Callers can retrieve details with `GET /api/runs/{id}`, or recover the receipt with `GET /api/runs/recovery/{key}` using the same visitor session. Repeating a key while its saved run exists returns that run. The admission gate protects work in progress. A run that was never saved, was deleted, or aged out of History has no durable replay record. Unkeyed requests and unconfirmed saves retain the full simulation response.

Hosted testing has observed occasional incomplete or delayed HTTP/1.1 bodies after Vercel reports that the function finished writing. HTTP/2 has completed equivalent extended workloads. The recovery lookup and the saved run remain usable independently of the initial response. The exact downstream cause remains open.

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
