# Moving CloudPilot history to Neon

CloudPilot stores simulation history in public.simulation_runs. Supabase-specific behavior is confined to the PostgREST repository and its service-role credentials and grants. The PostgreSQL adapter preserves UUIDs, timestamps, JSONB, metadata-only listings, visitor-scoped reads and deletes, retention, and first-write-wins replay. It uses bound parameters and transaction-local visitor scope. The runtime login must enforce RLS. Keep the existing bridge key and visitor cookies so existing visitor IDs continue to resolve to their records.

## Backup and migration

1. Confirm the source project is reachable and inventory any tables, views or jobs outside the CloudPilot migration. The script covers the application history table only. Keep any provider backup separately. For a full logical dump with pg_dump, obtain the source's direct database connection from its dashboard and retain the archive in private storage.
2. For a rehearsal, run `python scripts/migrate_neon.py <new-private-directory> --backup-only` from the repository root. Set local `SUPABASE_DATABASE_URL` to the direct connection or the Supabase session pooler on port 5432. Set `SUPABASE_CA_FILE` to the provider's CA file for verified TLS. The SQL backup uses a read-only repeatable-read snapshot. Without a SQL URL, the PostgREST fallback preserves raw pages and compares two scans. Block source writes for the final export to avoid cutover drift. [Supabase PostgreSQL TLS setup](https://supabase.com/docs/guides/database/psql)
3. Run `python scripts/migrate_neon.py <new-private-directory>` for the final export and import. Use the direct owner connection in local `NEON_DATABASE_URL`. The restore uses a single transaction, retains existing IDs, and verifies the entire target against staging. Missing, conflicting or extra rows abort the import. To import a verified backup use `--restore`. Secure the backup and its manifest together.
4. Create a separate PostgreSQL runtime login using SQL and a securely set password. Keep it outside owner, administrator and BYPASSRLS roles. Grant CONNECT on neondb, USAGE on schema public, and SELECT, INSERT, DELETE on public.simulation_runs. Do not enable the Neon Data API or expose database credentials to Vercel. Verify with two synthetic visitor sessions and confirm the migration owner is rejected by application readiness.

## Render cutover

For a Neon-backed local rehearsal on Windows, use WSL or start Uvicorn with a selector event loop. From the repository root with the restricted runtime variables configured, run:

```powershell
python -c "import asyncio,sys,uvicorn; sys.path.insert(0,'backend'); runner=asyncio.Runner(loop_factory=asyncio.SelectorEventLoop); runner.run(uvicorn.Server(uvicorn.Config('app.main:create_app',factory=True,host='127.0.0.1',port=8000)).serve()); runner.close()"
```

Deploy the migration-compatible application with `DATABASE_BACKEND=supabase`. On Render set `DATABASE_WRITES_PAUSED=true` and set `DATABASE_CUTOVER_KEY` to a separate random secret of at least 32 characters. Confirm public simulation POSTs and deletes return 503. Leave the old instance time to drain its in-flight requests before taking the final source snapshot. Keep Supabase and its existing keys available.

After verifying the frozen source and target, set Render `DATABASE_BACKEND=postgres` and `POSTGRES_DATABASE_URL` to the restricted login's Neon pooled URL, leaving the pause enabled. Test write endpoints directly on Render with both the normal bridge key and the separate `X-CloudPilot-Cutover-Key` header. The Vercel proxy does not forward this header. Verify that only the disposable operator records appear in Neon and remove them after testing. Reopen public writes by setting `DATABASE_WRITES_PAUSED=false` and remove the temporary cutover key after acceptance. Keep the API bridge key, worker settings and existing production flags intact. Keep the owner URL local.

Neon transaction pooling is appropriate for this short-transaction workload. The adapter starts a small application pool with one warm connection and a maximum of four connections per process. It disables automatic prepared statements, uses transaction-local scope and requires verified TLS. Measure cold-start and save/readback latency before opening traffic. Keep the Neon import on the direct connection. [Neon connection pooling](https://neon.com/docs/connect/connection-pooling)

Check readiness, authenticated and cross-visitor history readback, and synthetic and CSV save, recovery and deletion using disposable visitors. Verify the original Supabase REST adapter can serve as a rollback target before cutover. A working Supabase SQL pooler is insufficient to verify the original adapter, which connects through PostgREST.

To diagnose a failed hosted readiness check during rollback, set `POSTGRES_DIAGNOSTICS=true` on Render while Supabase is active and writes are paused. Leave `POSTGRES_DATABASE_URL` set to the restricted pooled URL. The next startup runs one PostgreSQL pool and readiness probe in the background and logs connection stages, exception types and SQLSTATE when available. It uses the same verified TLS settings and RLS check as production readiness. Remove the diagnostic flag after collecting the logs.

Reopen writes after acceptance. If the Supabase project is paused, resume it and verify PostgREST access before selecting it. For rollback before Neon accepts user writes, set `DATABASE_BACKEND=supabase`, redeploy and verify readiness and visitor history. After Neon accepts writes, freeze writes first and reconcile inserts and deletions back to Supabase before switching. Keep both databases and private backups available throughout the rollback. [Supabase project restore instructions](https://supabase.com/docs/guides/platform/free-project-pausing#restoring-a-paused-project)

## Migration rehearsal results

The Supabase session pooler provided a verified TLS snapshot of 20 simulation runs across 12 visitor scopes. A full `pg_dump` custom archive was also created, decoded with `pg_restore` and checksummed. A direct Neon import preserved all columns and passed exact snapshot comparison. The unused public `allocation_events` table had zero rows and remains on Supabase. Supabase-managed schemas are included in the source archive as visible to the dump role and are outside the application migration.

The restricted login successfully exercised local CPU and extended CSV requests against the Neon pooler, including persistence, detail readback, replay, recovery, isolation and deletion of the two test records. After rehearsal cleanup, the source and destination still matched the 20-row snapshot.

## Migration complete on December 3, 2026

- Render verified the restricted Neon pooled login with certificate and hostname validation, active row-level security, and the required grants. All 20 records across 12 frozen visitor scopes matched field for field before cutover and again after acceptance cleanup. Hosted synthetic and CSV acceptance writes were verified directly in Neon and were absent from Supabase before removal. Public writes reopened after acceptance. [Cutover deployment](https://dashboard.render.com/web/srv-dc42ffqjnfac73bae1ug/deploys/dep-dc8irquq1p3s738934c0) · [Cutover CI](https://github.com/vaibhav-buildz/cloudpilot/actions/runs/47069163664)
- With the old CloudPilot Supabase project confirmed paused, production returned HTTP 200 for health and readiness after worker warm-up. An existing visitor opened migrated History details. The synthetic smoke test and a new CSV save, recovery, detail readback, visitor isolation and cleanup passed. Supabase remains the rollback target. The private logical dump and both 20-row snapshot checksums were verified.
- The initial CSV acceptance readback had one transport interruption. The acceptance rerun passed. After the Supabase pause, four readbacks of a new CSV result returned identical data through Render and Vercel using fresh and reused HTTP connections. The interruption did not recur, and the available logs did not establish its cause.
