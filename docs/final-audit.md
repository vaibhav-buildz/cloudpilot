# CloudPilot final production audit

## Release assessment

CloudPilot is ready to prepare a stable v1.0.0 application release for its documented research scope. Hosted execution, recovery, core regressions and the original CPU benchmark passed the checks below. The full extended study remains separate from the application release. The hosted delivery and persistence limits remain part of the release notes.

Hosted workload measurements were collected on baseline `9b28b0afceb7dfce472d49aa6579f2118549aba2`. This audit changes the frontend preview, header CSS, one development dependency and documentation. The worker, API, proxy, deployment settings and database schema use the same implementation as the measured baseline.

## Architecture and features

- React and Vite serve the guest workspace on Vercel. The same-origin Vercel function validates routes, forwards constrained requests, applies request and response limits and injects the server bridge credential.
- FastAPI on Render validates workload limits and guest scope. A separate preloaded worker runs one simulation at a time, with zero queued requests and a 42-second hard worker deadline. CPU-only limits are advertised separately. Extended production uses 3 services and 482 intervals.
- Supabase Postgres stores visitor-scoped metadata and results. History returns metadata first and loads full details on demand. Optional idempotency keys support saved-result recovery and same-key replay for the lifetime of a saved record.
- The workspace includes Overview, Research study, synthetic Simulation, CSV upload and preview, History, Compare, Efficiency and Sensitivity. It supports the legacy and custom-v1 generators, CPU and memory prediction and allocation charts, task metrics, validation-only recommendations, configuration copying and synthetic reruns, JSON and CSV exports and scoped deletion.

## Findings and fixes

- **CSV preview accepted input rejected by the hosted parser.** Preview now flags duplicate normalized CPU columns, inconsistent row widths, a service exceeding the interval cap and CPU magnitudes too large to square safely. The last row now applies the column cap even when the file has no final newline. A focused regression covers those boundaries.
- **Tablet navigation clipped links.** The shared navigation can wrap without changing link order, keyboard navigation or the existing compact mobile presentation. Chrome showed all links at 768 px after the fix.
- **Setup and data-handling documentation had drifted.** The root README now documents both experiment modes, the guest workflow and a tested loopback development setup. Deployment instructions wait for readiness before submitting test jobs. Database documentation gives a portable migration link and explains that saved results may contain sampled input-derived numeric chart traces.
- **CI flagged a critical Windows advisory in a transitive ESLint dependency.** The lockfile now resolves `cross-spawn` 7.1.2. The update is confined to development tooling. [Maintainer advisory](https://github.com/moxystudio/node-cross-spawn/security/advisories/GHSA-ghv9-86vm-4v8m)
- **The original full extended checkpoint cannot resume against the current source manifest.** The checkpoint is intact. Its record names the original source, dependencies and execution profile. The audit identifies the matching Git commit below so the study can resume with its original provenance.

## Scientific verification

The bundled, tracked and local CPU study summaries share SHA-256 `40826900bb6ef13720c978adcbbcab3ad576640236648dd7b7a1ec811616603f` after line-ending normalization. The original study covers 10 seeds at 200 services × 4,032 intervals. H1 and H2 were supported on 0 of 10 seeds. H3 was supported on 10 of 10, with maximum test violations of 1.030% on TIME and 1.135% on SERVICE against the 1.5% decision threshold. These results support the stated feasibility outcome. They do not establish ML superiority.

Regression checks cover TIME and SERVICE splits, past-only features, training, validation and test separation, prediction and allocation metrics, validation-only policy ranking, joint resource feasibility, task accounting, and legacy and custom-v1 reproducibility. Reused and fresh worker results match after excluding timing. Extended hosted readback checked finite CPU and memory predictions, the MSE/RMSE identity, allocation traces, joint violations, task totals, timings, throughput and backlog.

The full extended study has **one verified checkpoint of ten**, seed 1. Its 200 × 4,032 record passed checksum and geometry validation, and every recorded source hash matched commit `4f1040a74fd986c7c7d72f8dffe19b649391a75f`. The recorded environment is Python 3.12.10, NumPy 2.2.3, SciPy 1.18.1, scikit-learn 1.6.1 and threadpoolctl 3.8.0, with 8 Random Forest jobs and one native thread. Current source hashes differ for four engine files. Use the matching commit in a separate offline worktree with the recorded environment to resume the original series. Keep the checkpoint validator and artifacts intact. Seeds 2–10 were left pending. [Research protocol](method.md) · [Extended protocol](extended_protocol.md)

## Test evidence

- **Automated:** 145 backend and 61 frontend tests passed. Ruff, ESLint, TypeScript and the production build passed. Tests cover normal, invalid, empty and interrupted workflows, including CSV previews, comparison and efficiency, sensitivity configuration, recovery without resubmission, History, scoped deletion and export formula escaping.
- **Local developer setup:** FastAPI readiness and the Vite-proxied limits endpoint both returned HTTP 200 using the documented loopback setup. Local CPU and extended synthetic fixtures and an extended server-side CSV preview succeeded.
- **Browser:** All eight workspace routes and an unknown-route fallback were opened at desktop, 768 px and 320 px. Dark and light themes rendered, tablet navigation wrapped after the fix, and populated extended History displayed responsive filters, charts and export controls at 320 px. The live Compare page loaded existing CPU and extended records and downloaded JSON and CSV. Responsive review used Chrome emulation and representative visual checks. It does not constitute a full assistive-technology or accessibility certification.
- **Security:** Redacted Git history and the built bundle marker checks passed. The Python audit reported no known runtime advisories. npm reported two moderate React Router package entries, with no high or critical entries. The application uses client-only routing and fixed internal navigation. The Phase 2 production catalog query established RLS enabled, no `anon` or `authenticated` table grants and a service role that bypasses RLS. Phase 6 verified scoped persistence and cross-visitor denial through the production API. [Phase 2 security audit](security-audit.md)

## Hosted verification and performance

The first attempt caught a cold worker and returned explicit readiness and submission 503s. After warming Render, all six standard production smoke checks and the CPU-only CSV integration passed. The extended checks used disposable visitors and two sequential 3 × 482 workloads:

- **Synthetic:** 19.199 s engine, 19.366 s worker and 23.732 s wall time for the 85-byte receipt. Worker deadline headroom was 53.9%.
- **Aligned CSV:** 17.601 s engine, 17.773 s worker and 20.513 s wall time for the 85-byte receipt. Worker deadline headroom was 57.7%.
- **Hosted memory:** The CSV job's logged peaks were 68.9 MiB API RSS, 136.9 MiB worker RSS and 205.9 MiB combined RSS. The observed container peak was 150.8 MiB of its 512 MiB limit. RSS includes shared pages. Save and prune measured 904.5 ms and 321.0 ms for that run.
- **Persistence and recovery:** Both final runs persisted, returned equivalent saved numerical results, appeared as metadata in History and were hidden from a second visitor. An earlier extended run returned an unconfirmed save and the recovery lookup later found its persisted row. Test rows were removed without resubmitting the earlier request.
- **Cancellation and recycling:** A controlled disconnect produced a warming interval, restored readiness in 14.977 s and left no saved record. Regression tests separately exercised scheduled job-count recycling, timeout, crash, protocol mismatch and process cleanup. Production audit traffic stayed below the scheduled recycle threshold.

## Residual risks and deferred work

- Intermittent response-body delivery after server handoff has no established downstream cause. The web client uses compact completion and a separate detail request. When delivery or save confirmation is uncertain, History recovery reads the same guest scope and never automatically repeats work. A large detail download can still require a retry.
- Guest cookies are bearer credentials. Rate counters reset with the process, cold starts can delay readiness, and historical records are subject to retention. The broader CSP remains report-only. Existing guest sessions were preserved.
- The extended ten-seed research study remains incomplete. The application release includes the original CPU benchmark and the available extended pilot evidence. It does not imply results for the nine pending research seeds.
- Roll back application deployments together if a runtime regression requires it, keeping guest and database configuration stable. Follow the readiness and smoke procedure in the [deployment guide](DEPLOY.md).
