# CloudPilot Database Architecture and Migration Guide

Production stores CloudPilot run history in Neon PostgreSQL. FastAPI on Render connects to Neon's pooled endpoint using the restricted runtime role. Vercel forwards authenticated requests to Render and holds no database credentials.

---

## 1. Schema Definition

The table `public.simulation_runs` persists metadata and aggregate outcomes of workload simulations conducted through `/api/simulate` and `/api/simulate/csv`.

```sql
CREATE TABLE IF NOT EXISTS public.simulation_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    client_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('simulated', 'csv')),
    params JSONB NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ok', 'error')),
    result JSONB,
    error TEXT,
    duration_ms INTEGER
);

-- Index for efficient client scoping and recency pagination
CREATE INDEX IF NOT EXISTS idx_simulation_runs_client_created_at
    ON public.simulation_runs (client_id, created_at DESC, id DESC);
```

### Column Specifications

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | Primary Key, `gen_random_uuid()` | Unique identifier for the simulation run. |
| `created_at` | `TIMESTAMPTZ` | Not Null, Default `now()` | Timestamp when the run was initiated and recorded. |
| `client_id` | `TEXT` | Not Null | Scope derived from the verified bridge key and visitor UUID for hosted browser requests. Direct clients without a visitor header use a key-only scope. |
| `source` | `TEXT` | Check `('simulated', 'csv')` | Workload source category. |
| `params` | `JSONB` | Not Null | Run parameters (seed, services, steps, target violation). |
| `status` | `TEXT` | Check `('ok', 'error')` | Simulation completion state. |
| `result` | `JSONB` | Nullable | Full aggregate evaluation outcome and split metrics. |
| `error` | `TEXT` | Nullable | Sanitized error message if simulation failed. |
| `duration_ms` | `INTEGER` | Nullable | Wall-clock execution duration in milliseconds. |

---

## 2. Stored Data vs. Excluded Data

To uphold privacy and data minimization standards:

### What Is Stored
- Unique run UUIDs and creation timestamps.
- One-way scope identifier derived from the verified bridge key and, when present, the visitor UUID.
- High-level simulation parameters (e.g. `seed`, `n_services`, `n_steps`, `target_violation`).
- High-level CSV dimensions (e.g. `n_services`, `n_steps`, `target_violation`).
- Aggregate allocation performance metrics and bounded chart traces. Traces can contain sampled numeric demand and allocation values derived from an uploaded dataset.
- Execution timing telemetry (`duration_ms`).

### What Is NOT Stored
- **Uploaded CSV files**: File bodies and complete input datasets are excluded. Saved chart traces can still contain sampled values, so use synthetic or nonsensitive workloads on the public host.
- **Uploaded file names**: Original client file paths or names are discarded immediately upon parsing.
- **API Keys / Secrets**: Plaintext API keys and secrets are **never** persisted.
- **Client IP addresses**: Client network locations are excluded from the database table.

---

## 3. Row Level Security (RLS) & Access Model

The [production schema](../backend/migrations/0001_simulation_runs.sql) enables row-level security, revokes table grants from `PUBLIC`, and applies the visitor scope to both row visibility and write checks:

```sql
-- Enable Row Level Security (RLS)
ALTER TABLE public.simulation_runs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.simulation_runs FROM PUBLIC;

CREATE POLICY visitor_scope ON public.simulation_runs
USING (client_id = nullif(current_setting('cloudpilot.client_id', true), ''))
WITH CHECK (client_id = nullif(current_setting('cloudpilot.client_id', true), ''));
```

### Security Rationale
1. The runtime role has `CONNECT`, schema `USAGE`, and table `SELECT`, `INSERT`, and `DELETE`. Keep ownership, administrative privileges, and `BYPASSRLS` outside that role.
2. The adapter enforces `sslmode=verify-full` with a trusted CA bundle. Readiness verifies that the runtime role is subject to RLS and can query the history table.
3. The adapter sets the verified visitor scope within each transaction. Run queries also filter on that scope. The transaction-local setting works with Neon transaction pooling, and automatic prepared statements are disabled.
4. After a successful save, the backend prunes runs beyond the latest 50 per visitor. History lists metadata first and loads full results on demand.

---

## 4. Schema Setup and Rollback

Apply the PostgreSQL schema for a new Neon environment using a separate administration connection. Use the [Neon migration and rollback runbook](neon-migration.md) for source backup, migration verification and rollback. The original [Supabase schema migration](../supabase/migrations/0001_simulation_runs.sql) and PostgREST adapter are retained for recovery.

### Local Development Fallback
Local development can use `InMemoryRunRepository` with the default backend selection and no Supabase settings. To test Neon locally, explicitly set `DATABASE_BACKEND=postgres` and use a restricted development connection. No database installation is needed for unit tests.
