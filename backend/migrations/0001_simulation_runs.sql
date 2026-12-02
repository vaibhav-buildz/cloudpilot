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
CREATE INDEX IF NOT EXISTS idx_simulation_runs_client_created_at
    ON public.simulation_runs (client_id, created_at DESC, id DESC);
ALTER TABLE public.simulation_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.simulation_runs FROM PUBLIC;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
                   AND tablename = 'simulation_runs' AND policyname = 'visitor_scope') THEN
        CREATE POLICY visitor_scope ON public.simulation_runs
        USING (client_id = nullif(current_setting('cloudpilot.client_id', true), ''))
        WITH CHECK (client_id = nullif(current_setting('cloudpilot.client_id', true), ''));
    END IF;
END $$;
