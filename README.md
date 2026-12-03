# CloudPilot

CloudPilot is a research application for comparing resource-allocation policies on simulated cloud workloads. The [hosted workspace](https://cloudpilot-orcin.vercel.app) supports CPU-only and extended CPU, memory and task evaluation for synthetic workloads and aligned CSV data. The Research page presents the original ten-seed CPU study. H1 and H2 received no support across the ten seeds. H3 met its feasibility decision rule on all ten seeds.

## Workspace

- **Overview and Research study** show the protocol, benchmark comparisons and hypothesis outcomes.
- **Simulation and CSV upload** run legacy or custom-v1 synthetic experiments and uploaded workloads. CSV upload provides a local preview and optional server validation.
- **History** lists results for the current guest session. Open full details, copy a configuration, rerun a synthetic experiment, export JSON or CSV, or delete a saved run. After an interrupted response, use the same browser session to check for a saved result.
- **Compare, Efficiency and Sensitivity** use saved runs for partition-level comparison, resource and task metrics, bounded sequential sweeps and recommendations based on validation data.

The browser sends same-origin requests to a Vercel proxy. The proxy keeps its backend key server-side and forwards a visitor scope to FastAPI on Render. A separate persistent worker runs the simulation. Production stores saved runs in Neon PostgreSQL through a restricted, pooled connection with verified TLS and row-level security. Guest History depends on the browser cookie.

The hosted extended workload cap is **3 services × 482 intervals**. The hosted worker processes one simulation at a time, allows zero queued requests and enforces a **42-second** deadline. Larger extended experiments use the [offline protocol](docs/extended_protocol.md). See the [final audit](docs/final-audit.md) and [production security audit](docs/security-audit.md) for verification and known limitations.

## Run locally

Install Git, Python 3.12 and Node.js 20 or a compatible newer LTS with npm. Run the following from the repository root. Use the platform activation command shown below.

```sh
python -m venv .venv
source .venv/bin/activate
python -m pip install -r backend/requirements-dev.txt
```

On Windows PowerShell, replace the activation line with `.\.venv\Scripts\Activate.ps1`. You can also run commands with `.\.venv\Scripts\python.exe` directly.

Vite’s development proxy forwards requests to your local API without a bridge credential. For a loopback-only development server, explicitly enable development authentication bypass:

```sh
APP_ENV=development DEV_AUTH_DISABLED=true python -m uvicorn app.main:create_app --app-dir backend --factory --host 127.0.0.1 --port 8000
```

PowerShell equivalent:

```powershell
$env:APP_ENV = "development"
$env:DEV_AUTH_DISABLED = "true"
python -m uvicorn app.main:create_app --app-dir backend --factory --host 127.0.0.1 --port 8000
```

To enable extended mode locally, set `ENABLE_EXTENDED_SIMULATION=true` before starting the backend. To test direct authenticated requests, run `python scripts/make_env.py` from the repository root, keep the generated `.env` there, and remove the development bypass from the shell before restarting. Use the generated key in the direct client's `X-API-Key` header. Use the same working directory as the settings file.

Start Vite in a second terminal:

```sh
cd frontend
npm ci
npm run dev
```

Open `http://localhost:5173`. The default local store is in memory and clears on restart. The local Vite bypass uses a single development scope. Test separate guest sessions through the Vercel proxy. Keep the backend and Vite loopback-bound when using the bypass.

## Checks

```sh
cd backend
python -m pytest
python -m ruff check .
python -m ruff format --check .
cd ../frontend
npm run lint
npm exec -- tsc --noEmit
npm run test
npm run build
```

## API and deployment

- `GET /health` checks process liveness. `GET /ready` also checks worker readiness and database availability.
- `GET /api/limits` advertises active caps. `GET /api/methods` lists evaluation methods.
- `POST /api/simulate` accepts a synthetic configuration. `POST /api/simulate/csv` accepts multipart CSV and optional `preview=true` for server validation without training or persistence.
- `GET /api/runs` returns paginated metadata. `GET /api/runs/{id}` returns full details, and `DELETE /api/runs/{id}` deletes a run in the current scope.
- Simulation POSTs support an optional UUID4 `Idempotency-Key` and `X-CloudPilot-Response: receipt`. `GET /api/runs/recovery/{key}` retrieves a confirmed completion for the same visitor. See the [recovery contract](docs/phase3.md#recovering-a-saved-run).

Direct Render `/api` routes require the bridge API key. Production disables public OpenAPI and interactive docs. See the [deployment guide](docs/DEPLOY.md), [database architecture](docs/database.md), [Neon migration and rollback runbook](docs/neon-migration.md) and [frontend documentation](frontend/README.md).
