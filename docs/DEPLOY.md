# CloudPilot Deployment Guide

This guide covers deploying CloudPilot across three services:
- **Database**: Neon PostgreSQL, accessed by Render through the pooled endpoint
- **Backend**: FastAPI on Render (`render.yaml` Blueprint)
- **Frontend & Serverless Proxy**: React + Vite + Vercel Function (`frontend/`)

---

## Environment Variables

All variable names match [backend/app/config.py](../backend/app/config.py) and [frontend/api/[...path].ts](../frontend/api/%5B...path%5D.ts).

| Name | Where Set | Secret | Notes |
| :--- | :--- | :--- | :--- |
| `APP_ENV` | Render / Local | No | Set to `production` on Render (`development` locally). |
| `CLOUDPILOT_API_KEY` | Render / Vercel / Local | Yes | Shared secret (>= 32 chars in production). Never put in `VITE_*`. |
| `DEV_AUTH_DISABLED` | Local only | No | Keep `false` (default) in production. |
| `ALLOWED_ORIGIN` | Render / Local | No | Exact Vercel origin URL in production (no `*`). |
| `RATE_LIMIT_PER_MIN` | Render / Local | No | Per-client sliding window limit (default `30`). |
| `GLOBAL_SIM_PER_MIN` | Render / Local | No | Global `/api/simulate*` cap across all clients (default `20`). |
| `SIM_MAX_STEPS` | Render / Local | No | Max time steps per simulation (default `1000`). |
| `SIM_MAX_SERVICES` | Render / Local | No | Max services per simulation (default `20`). |
| `SIM_TIMEOUT_SECONDS` | Render / Local | No | Worker startup, CSV parsing, engine, and encoding budget. Defaults to `42` seconds and is capped at `42` in production. |
| `SIM_MAX_CONCURRENT` | Render / Local | No | Simultaneous simulation requests per Uvicorn process (default `1`). Excess requests receive a busy response immediately. |
| `SIM_RF_JOBS`, `SIM_NATIVE_THREADS` | Render / Local | No | Random Forest jobs and BLAS/OpenMP threads per web worker (both default to `1`). |
| `ENABLE_PRODUCTION_EXTENDED_SIMULATION` | Render | No | The existing production rollout uses `true`. New Blueprint deployments default to `false` pending hosted verification. |
| `SIM_EXTENDED_MAX_SERVICES`, `SIM_EXTENDED_MAX_STEPS` | Render / Local | No | Hosted caps `3` and `482`. Local defaults are `4` and `600`, with opt-in through `ENABLE_EXTENDED_SIMULATION`. |
| `DATABASE_BACKEND` | Render / Local | No | Set explicitly to `postgres` in production. The legacy `supabase` setting selects the rollback adapter. |
| `POSTGRES_DATABASE_URL` | Render / Local | Yes | Restricted Neon runtime login's pooled URL. The backend enforces `sslmode=verify-full` with a CA bundle. |
| `DATABASE_WRITES_PAUSED` | Render | No | Normally `false`. Set to `true` for cutover or rollback maintenance. |
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | Render / Local | Yes (key only) | Legacy PostgREST adapter settings kept for rollback. |
| `BACKEND_URL` | Vercel / Local | No | Render backend base URL (`https://...`), used server-side by proxy. |

---

## Ordered Deployment Steps

### 1. Push Code to GitHub
Push `main` to `vaibhav-buildz/cloudpilot` and confirm all CI jobs (Backend, Frontend, Gitleaks) are green.

### 2. Verify the Neon Schema and Runtime Role
Apply [the PostgreSQL schema](../backend/migrations/0001_simulation_runs.sql) to a new Neon database using an administrative connection kept outside Render. Give the separate runtime login `CONNECT` on the database, `USAGE` on schema `public`, and `SELECT`, `INSERT`, and `DELETE` on `public.simulation_runs`. The runtime role must be subject to the table's RLS policy. Use the restricted role's pooled connection URL for Render. See the [database access model](database.md#3-row-level-security-rls--access-model).

### 3. Deploy Backend on Render (Blueprint)
1. In the Render dashboard, choose **New + -> Blueprint** and connect `vaibhav-buildz/cloudpilot`.
2. Render reads [render.yaml](../render.yaml) and creates `cloudpilot-backend` using `backend/Dockerfile`.
3. Configure `CLOUDPILOT_API_KEY` and `ALLOWED_ORIGIN`. On a new service, generate a random bridge key of at least 32 characters and use a placeholder origin such as `https://placeholder.invalid` until Vercel gives you the frontend URL. Keep the existing bridge key on a service with saved History to preserve visitor access.
4. In **Environment**, explicitly set `DATABASE_BACKEND=postgres`, set `POSTGRES_DATABASE_URL` to the restricted pooled Neon URL, and leave `DATABASE_WRITES_PAUSED=false` for normal operation. The Blueprint lists the legacy Supabase variables for rollback. Keep existing rollback values in place.
5. Wait for the deploy to finish and copy the Render service URL (`https://<service>.onrender.com`).

### 4. Deploy Frontend & Proxy on Vercel
1. In the Vercel dashboard, import `vaibhav-buildz/cloudpilot`.
2. Set **Root Directory** to `frontend` and **Framework Preset** to `Vite`.
3. Add server-side Environment Variables (do **not** prefix with `VITE_`):
   - `BACKEND_URL`: your Render service URL from Step 3 (no trailing slash).
   - `CLOUDPILOT_API_KEY`: the exact same key set on Render.
4. Deploy and copy the production Vercel URL (`https://<project>.vercel.app`).

### 5. Set `ALLOWED_ORIGIN` on Render & Redeploy
1. Return to Render -> `cloudpilot-backend` -> **Environment**.
2. Update `ALLOWED_ORIGIN` to the exact Vercel URL from Step 4 (e.g. `https://cloudpilot.vercel.app`, no trailing slash).
3. Trigger a manual redeploy (or save changes to trigger restart) so the CORS middleware picks up the Vercel origin.

### 6. Run End-to-End Smoke Test
From the repository root, use the Python environment from the [local setup](../README.md#run-locally). Set `BACKEND_URL`, `FRONTEND_URL`, and `CLOUDPILOT_API_KEY` in your operator environment. Call `GET /health`, then wait for `GET /ready` to return HTTP 200 before running the smoke scripts:

```bash
python scripts/smoke_test.py
python scripts/smoke_csv.py
```

All 6 checks (`health`, `ready`, `auth_required`, `proxy_simulate_and_readback`, `cors_preflight`, `simulation_caps`) must print `PASS`.

### Database rollback

The original Supabase project is retained in a paused state. To roll back after Neon has accepted public writes, freeze writes, resume the Supabase project, verify its PostgREST credentials, and reconcile Neon inserts and deletes before changing `DATABASE_BACKEND`. Keep the private backups available. Follow the [migration and rollback runbook](neon-migration.md#render-cutover) for the full procedure.

---

## Render Free-Tier Cold Starts & Proxy Timeout Behavior

- Render documents a roughly one-minute wake-up after idle spin-down. Warm the backend with `GET /health` before running the production smoke scripts. [Render free services](https://render.com/docs/free)
- The backend allows 42 seconds for the worker, four seconds for save confirmation, and two seconds for pruning. The proxy covers the complete upstream response for 55 seconds, leaving about seven seconds for transport and backend response handling. Vercel allows the function 60 seconds total. [Vercel proxy](../frontend/api/%5B...path%5D.ts)
- Definite warm-up or busy responses can be retried after readiness. For an ambiguous simulation response, use [saved-result recovery](phase3.md#recovering-a-saved-run). The proxy aborts the upstream request on disconnect.

## Persistent Worker Rollout

- The Render Blueprint sets `SIM_WORKER_MODE=persistent`, with `WEB_CONCURRENCY=1` and `SIM_MAX_CONCURRENT=1`. The worker is recycled after `SIM_WORKER_MAX_JOBS` completed replies (default `25`) or when Linux worker RSS reaches `SIM_WORKER_RECYCLE_RSS_MIB` (default `256`). Set `SIM_WORKER_MODE=per-request` to roll back worker reuse.
- `/health` checks API liveness. `/ready` also requires the persistent worker to have finished preloading and the database to respond. Simulations return 503 during worker replacement. Render logs include preload time, per-job timing, sampled API and worker RSS, and container memory when available.
- For an extended canary, keep `ENABLE_PRODUCTION_EXTENDED_SIMULATION=false` and set `ENABLE_PRODUCTION_EXTENDED_CANARY=true` on Render. Direct requests use the existing API key and `X-CloudPilot-Extended-Canary: 1`. The Vercel proxy strips incoming canary headers and generates the opt-in only on simulation POSTs with the server API key supplied as a bearer credential. Keep this credential in the operator environment. Public limits remain disabled.
- To end the canary, set `ENABLE_PRODUCTION_EXTENDED_CANARY=false` and redeploy Render. To revert worker reuse, also set `SIM_WORKER_MODE=per-request`. Keep `ENABLE_PRODUCTION_EXTENDED_SIMULATION=false` until hosted acceptance passes. Verify `/ready`, check that public `/api/limits` has null extended caps, and run the CPU-only smoke and CSV checks.

## Conservative extended rollout

When enabled, hosted extended-v1 accepts three services and 482 consecutive five-minute intervals. Larger experiments use the [offline extended protocol](extended_protocol.md). The Blueprint sets the caps and keeps both extended flags off. For public rollout, set `ENABLE_PRODUCTION_EXTENDED_SIMULATION=true` in the Render environment after the reviewed code deploys. A Blueprint sync can restore the safe default.

With `BACKEND_URL` and `FRONTEND_URL` set, run `python scripts/smoke_extended.py`. It runs three equal-seed synthetic cases and one aligned CSV through Vercel, uses the advertised caps up to the fixture size, and checks results, readback, visitor isolation, and at least 20% worker deadline headroom. If acceptance fails, set `ENABLE_PRODUCTION_EXTENDED_SIMULATION=false`, redeploy, and verify that `/api/limits` no longer advertises extended caps.

For private verification, also set `CLOUDPILOT_API_KEY` in the operator environment and run `python scripts/smoke_extended.py --private-canary 3 482`. It first runs the same synthetic workload directly on Render, then compares it with the three Vercel runs. Match the script's request ID against Render's ASGI send completion and Vercel's `proxy_response` events. Compare the upstream header and body durations with the client's header and body durations. ASGI send completion and Node's response finish report local handoff to the server transport. The client measurement confirms receipt.
