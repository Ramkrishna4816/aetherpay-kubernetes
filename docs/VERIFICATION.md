# Verification and file inventory

## December 28 results (current)

Run on Windows 11 with Node 22.21.0, Docker 29.1.3, PostgreSQL 16.15 (local suites) and PostgreSQL 17 (Compose), after a clean `npm ci`.

| Check | Result |
| --- | --- |
| `npm ci` and `npm audit` | Passed, 0 vulnerabilities. Kysely, Vitest and other vulnerable packages were upgraded from a baseline of 21 advisories. |
| `npm run build`, `npm run lint` | Passed |
| `npm test` with `TEST_DATABASE_URL` | 140 passed, 0 failed, 0 skipped, 25 files |
| `npm run test:acceptance` | Passed. API smoke, dashboard browser smoke and demo browser smoke ran against separate API and worker processes, with the frontend served under the `vercel.json` headers. The test API origin replaces `https:` in `connect-src`. |
| `npm run test:compose` | Passed. Fresh image, API and worker, tenant isolation, worker delivery to the demo receiver, the HTTPS edge through Caddy (redirect, HSTS, CORS allowlist, body limit, forged client addresses), restore of a dump written by the backup service, and a payment captured by the application on that restored database from a switched image tag. |
| Vercel install and build in an isolated copy | Passed. The bundle contains the HTTPS API origin and no loopback address. A localhost origin is rejected. |
| Caddy | `/demo-receiver` returned 404, including case, encoding and slash variants. |
| Backup loop | Wrote on start, kept running, and pruned to `BACKUP_KEEP`. With PostgreSQL stopped, it reported the failure, wrote no file and kept the existing dumps. |
| GitHub Actions | Passed. See [GitHub Actions results](#github-actions-results). |
| VPS, public DNS, certificate issue, Vercel hosting | **Not run.** Nothing has been deployed. |
| Off-server backup upload and rebuild on a new server | **Not run.** The upload script was only checked with a stand-in for restic. |
| Load testing | **Not run.** No throughput claim. |

### Known limitations

- Gateways are simulators. Nothing here is a real payment integration or a PCI DSS assessment.
- A simulated timeout fails before authorizing, so failing over is safe here. With a real gateway, a timeout needs a status query or reversal before trying another one.
- Circuit and fault state is in the API process. Run one API container.
- Webhooks are delivered at least once. A payment whose gateways all fail stays in Processing until it is resumed.
- Expired sandboxes lose access, but their rows remain because the ledger is append-only.
- Operations left unresolved before migration 005 have no stored request and still need their original idempotency key.

## Kubernetes results

Run on 28 December 2026 by `npm run test:k8s`, on a disposable single-node K3s v1.37.4 cluster in Docker on Windows 11 (AMD64). The chart was installed with the production values by the restricted deploy account, not an administrator.

| Check | Result |
| --- | --- |
| Chart lint, and manifests against the Kubernetes 1.34 schemas | Passed for development and production values. The API server also accepted the plain manifests in a dry run. |
| Install and startup | Passed. Migrations ran, every pod became ready and every volume was bound. |
| HTTPS | Passed. cert-manager obtained a certificate through an HTTP-01 challenge from Pebble, Let's Encrypt's test server. |
| Ingress | Passed. Page and API routing, redirect to HTTPS, HSTS, no public `/metrics` or demo receiver, forged client addresses rejected, and separate limits per visitor. |
| Application | Passed. API smoke, tenant isolation, worker webhook delivery, and the browser demo through the ingress. |
| Network and pod restrictions | Passed. An unrelated pod could not reach PostgreSQL or Redis. The worker reached the internet but not the Kubernetes API or a private address. A privileged pod was refused. |
| Rolling update | Passed with continuous traffic: 1,415 requests, 0 failed |
| Broken release, then `helm rollback` | Passed with continuous traffic: 2,866 requests, 0 failed |
| `kubectl rollout undo`, scaling | Passed. Frontend scaled to 3 and worker to 2, then back to the declared numbers. |
| Probes | Passed. With Redis stopped, the API left traffic, did not restart, and returned on its own. |
| Persistence | Passed. Ledger counts and total were unchanged after deleting the PostgreSQL, API and worker pods, and after restarting the node. |
| Backup and restore | Passed. The CronJob's dump was restored into a new database, and the application captured a payment on it. An earlier run failed here, because a new pod is refused by the network policies for a moment. Both jobs now wait for PostgreSQL, and 12 further restores all succeeded. |
| Uninstall and reinstall | Passed. All three volumes remained, and the reinstalled release found the same ledger. |
| ARM64 | Passed under emulation. API, worker and frontend images were built, started and became healthy. **Not run on real ARM hardware.** |
| Image scan (Grype) | No fixable high or critical vulnerabilities in the three AetherPay images. The first scans found several in the frontend base image, so it now uses the official slim nginx image with Alpine security updates applied. PostgreSQL, Redis, Traefik and cert-manager images were not scanned. |

Whole-cluster use at rest was about 1.2 GB of memory, including cert-manager and the test certificate server.

**Not run:** a real server or cloud account, Oracle Cloud, public DNS with Let's Encrypt itself, the `deploy.yml` workflow and its SSH tunnel, off-server backup copies, and load testing. Autoscaling is not configured.

## GitHub Actions results

[Run 52303550064](https://github.com/Ramkrishna4816/aetherpay-kubernetes/actions/runs/52303550064) of `ci.yml` tested commit `7769f58` on 28 December 2026, on GitHub's AMD64 Ubuntu runners. All seven jobs passed in about 10 minutes.

| Job | Result |
| --- | --- |
| `verify` | Passed. Lint, build, `npm audit` with 0 vulnerabilities, 140 tests in 25 files with none failed or skipped, local acceptance with both browser suites, and the Vercel build. |
| `compose` | Passed. The production Compose test, including tenant isolation, the HTTPS edge and PostgreSQL restore. |
| `manifests` | Passed. Helm chart lint, manifest schema checks, the check that the plain manifests match the chart, and `actionlint`. |
| `kubernetes` | Passed in 355 seconds on K3s v1.37.4. HTTPS from the Pebble test server, restricted networking, browser demo, rolling update (848 requests, 0 failed), broken release and Helm rollback (2,648 requests, 0 failed), scaling, probes, node restart, backup and restore, and reinstall with the same data. |
| `images` (API, worker, frontend) | Passed. Each image was built and scanned with Grype, which found no vulnerability with an available fix. The scan covers the AMD64 build, and does not report vulnerabilities that have no fix yet. |
| Publishing | Passed. All three images are in GitHub Container Registry for AMD64 and ARM64, tagged with the full commit SHA. The ARM64 images have not run on real ARM hardware. |

[The deployment guide](KUBERNETES.md#published-images) records who can download the images.

## Repository security review

Done on 28 December 2026, to prepare the repository for public release.

| Check | Result |
| --- | --- |
| Secrets in all files and Git history | None found by Gitleaks, TruffleHog and a manual search. Every scanner match was a test value or a password placeholder. |
| Environment files, private keys, database dumps, Kubernetes Secrets | None committed. The `.env` examples hold blanks, sample settings and the local development password. |
| Workflow credentials | Workflows use GitHub's own short-lived token and named secrets. The only written password belongs to the temporary CI database. |
| Deploy account | Tested against a K3s API server. It could not read or change anything in another namespace, create a role or token, or run a privileged pod. Outside its namespace it can read only the public certificate list that Kubernetes shows to every service account. It can read this namespace's own Secrets. |

The sections below are the earlier history. Statements there about blocked checks or open advisories are superseded.

## Earlier workspace results

| Check | Observed result |
| --- | --- |
| `npm ci` | Blocked. PowerShell rejected `npm.ps1`. Retrying through `npm.cmd` and a workspace cache reached the installer, which was denied access to registry downloads. |
| `npm run build` | Passed backend TypeScript and frontend TypeScript/Vite. |
| `npm run lint` | Passed the repository's frontend ESLint command. |
| `npm test` | 112 passed and 13 skipped across 23 files. The skipped files require `TEST_DATABASE_URL`. |
| PostgreSQL integration | A direct connectivity attempt was refused. The 13 skipped cases cover atomic commits, currency and journal invariants, simulated recovery, tenant isolation, migration, and SQL webhook recovery. |
| Live API smoke | Attempted. Connection to `127.0.0.1:3000` was refused because the local stack could not start. |
| Playwright | Smoke script passed syntax checking. The runner was blocked by the missing `playwright` module. |
| Chrome browser | Checked the signed-out route at 320, 390, 768 and 1280 px. A separate fixture-backed browser run exercised sign-in, creation, authorization, capture, ledger, and reconciliation details at 320 px. |
| Webhook tests | Passed transport and worker shutdown tests with a local listener. SQL publisher, durable retries, lease recovery and dead-letter replay are covered by the PostgreSQL cases. |
| Production Compose | Configuration parsed and confirmed the internal data network, proxy-only public ports and restore database override. Runtime startup was blocked by the absent Docker engine pipe. |
| Vercel-mode Vite build | Passed with an HTTPS API origin. The built JS used that origin and contained no loopback API address. Missing and HTTP production origins were rejected. |
| Dependency audit | The npm audit endpoint was unreachable. This workspace did not refresh the historical dependency audit. |
| VPS, Vercel, and backup restore | The deployment configuration and restore commands are documented. Local acceptance and the restore rehearsal remain pending. |

Successful Node checks used dependencies recovered from local AetherPay snapshots. The dependency lockfile is unchanged. Six installed copies differed from the lockfile during these checks: backend `qs` 6.15.3 instead of 6.15.4, `body-parser` 1.20.8 instead of 1.20.9, `brace-expansion` 5.0.9 instead of 5.0.13, `proxy-addr` 2.0.7 instead of 2.0.8, root `qs` 6.15.3 instead of 6.16.2, and `source-map-js` 1.2.1 instead of 1.2.2. The matching esbuild 0.21.5 binary launched Vitest. A clean lockfile install is still required for local sign-off.

## December 6 recheck

- Build and lint passed again with the recovered dependencies. A parallel verification run hit credential hashing and webhook transport timeouts. A standalone rerun with four Vitest workers passed 112 tests and skipped 13. The transport test still verifies signed delivery, redirect refusal, and timeout through an actual loopback receiver.
- Isolated `npm ci` failed with registry `EACCES`. Offline installation reported `ENOTCACHED` for the locked Vite archive. The production dependency audit was also denied registry access. Playwright remains unavailable locally.
- The browser smoke now checks the exact payment status badge, healthy database and Redis connections, and any successful webhook 2xx response. Its syntax check passed. The Playwright runner stopped at the missing package before opening a browser.
- PostgreSQL and Redis connections were refused, and the scoped PostgreSQL run skipped all 13 tests again. Docker's engine pipe was initially absent. Launching the installed Docker Desktop brought up its processes and named pipes. The managed shell received permission denied on both the default and Linux engine pipes. `npm run test:compose` stopped at the engine preflight, before creating the test project.
- The new Compose command passes syntax checking. Compose configuration inspection confirmed project and backend image isolation, the internal data network, proxy-only published ports, and the restore database override. The live command covers API and worker startup, both tenant roles, backup and restore with application-role readback, and Caddy configuration validation. The restore comparison includes actual postings, outbox events, operation state, and reconciliation records. Delivery recovery has separate PostgreSQL tests.
- Published advisories still cover the locked versions of Kysely and Express's nested `qs`. The source review did not find the affected Kysely builder or `qs.stringify` paths in application code. The dependency audit and upgrades remain open. [Kysely advisory](https://github.com/advisories/GHSA-pv5w-4p9q-p3v2) · [qs advisory](https://github.com/advisories/GHSA-6pq8-jhm2-2vcw)

## December 6–7 source review and acceptance

The workspace is an archive without a root `.git` directory. `git status --short --branch` reported that it was outside a Git repository. The review compared tracked source and additions against the supplied bundle head `fb85b62f05a0359720fede1702d0cbdda64a6189`, ignoring line-ending-only differences. It covered the 83 files in the complete starting diff, including both Compose files, the backend Dockerfile, environment examples, Caddy, CI, smoke scripts, and runbooks. The starting diff is in the ignored local file `.npm-cache/current-complete-review.diff`.

| Command or check | Observed result |
| --- | --- |
| `npm ci` in an isolated copy with the same workspace manifests and lockfile | Failed on npm registry access with `EACCES`. The existing installed dependency tree was preserved. Its 340 applicable package versions match the lockfile, including Playwright 1.62.1. |
| `npm run build` | Passed, including backend TypeScript and frontend TypeScript/Vite. |
| `npm run lint` | Passed. The root command runs frontend ESLint. |
| `npm test` with `TEST_DATABASE_URL` | **129 passed, 0 failed, 0 skipped** across 23 files on PostgreSQL 16.15. The run included all 16 PostgreSQL cases (8 payment reliability, 3 atomic commit and 5 webhook). The disposable test database was removed. |
| `npm run test:smoke` | Passed against the live API, PostgreSQL, Redis, and a separate worker using generated credentials for two merchants. Covered authentication, tenant isolation, state transitions, concurrent refunds, idempotency and recovery, ledger, reconciliation, scoped credentials, and health. |
| `npm run test:browser` | Passed on Playwright 1.62.1 using installed Chrome against the same real local stack. Covered sign-in, capture and refund, cancellation, simulated challenge, filters, ledger, gateway traces, reconciliation history, credentials, health, mobile layout, and sign-out. The browser inspected a newly delivered capture event with a successful attempt. |
| Signed webhook delivery | Passed. The loopback merchant receiver independently validated signatures on creation, authorization, capture, refund, and cancellation events. The API and separate worker both passed readiness checks. The disposable acceptance database was removed. |
| `npm run build --workspace=frontend-vault -- --mode vercel` | Passed using `VITE_API_BASE_URL=https://api.example.test` and an isolated output directory. The built JavaScript included the configured HTTPS origin and no loopback API origin. |
| `npm audit --omit=dev` | Exited 1. The registry audit endpoint could not be reached. The published advisories for the locked Kysely and `qs` versions remain open. |
| `docker version` and `docker --host npipe:////./pipe/dockerDesktopLinuxEngine info` | Access to both local engine pipes was denied after Docker Desktop was started. The Compose file parsed with fixture configuration and retained the internal data network, proxy-only port publication and restore database override. |
| `npm run test:compose` | Exited 1 at `docker info`. Container build, startup, Caddy validation and restore verification never started. |
| `bash -n deploy/postgres/10-application-role.sh` | Passed. Invoking the script with matching owner and application passwords exited 1 before reaching `psql`. |

An initial run while PostgreSQL was unavailable passed 113 tests and skipped 15 integration cases. After PostgreSQL and Redis returned, the full suite executed all cases. The first browser run found an exact-label locator failure. The first signed delivery run found that a roughly 21-second clock difference between the Windows host and PostgreSQL could cause the publisher to acknowledge new events without creating deliveries. Both issues were corrected before the final passing runs.

### Changes from the review

- Reconciliation validates calendar dates, labels each side of a currency mismatch using its own currency, and detects feed-named mismatched captures in dated windows while keeping merchant isolation.
- The payment outbox uses the PostgreSQL clock for subscription ordering. The new integration case covers payment creation, transition events, a standalone append with an older application timestamp, and the cutoff for a later subscription.
- Webhook startup verifies stored secrets against the configured encryption key before the worker polls. The transport keeps the HTTP demo exception loopback-only and explicitly verifies TLS certificates for HTTPS.
- Dashboard sign-out clears the local bearer promptly, stale CSV reads cannot overwrite a newer selection, and the browser smoke selects named comboboxes and identifies the delivered event it created.
- PostgreSQL bootstrap rejects weak or shared owner and application passwords on a fresh volume.

Local functional acceptance passed. Public interviewer-demo acceptance remains open until the clean install and dependency audit succeed, the flagged dependencies are reviewed, and the production Compose build, proxy, and backup restore check pass. The local test server ran PostgreSQL 16.15. The production Compose image uses PostgreSQL 17.

### Files changed in this review

```text
apps/backend-core/src/api/reconciliation.ts
apps/backend-core/src/engine/paymentIntentRepository.ts
apps/backend-core/src/events.ts
apps/backend-core/src/reconciliation/fetcher.ts
apps/backend-core/src/webhook/lifecycle.ts
apps/backend-core/src/webhook/transport.ts
apps/backend-core/tests/payment_reliability.integration.spec.ts
apps/backend-core/tests/webhook.integration.spec.ts
apps/backend-core/tests/webhook.spec.ts
apps/backend-core/tests/webhook_transport.spec.ts
apps/frontend-vault/src/App.tsx
apps/frontend-vault/src/components/ObservabilityConsole.tsx
apps/frontend-vault/src/components/OpsDashboard.tsx
apps/frontend-vault/src/settlementCsv.ts
apps/frontend-vault/vite.config.ts
deploy/postgres/10-application-role.sh
docs/DEPLOYMENT.md
docs/VERIFICATION.md
scripts/browser-smoke.cjs
```

## Demonstration limits

- The acquirers and challenge flow are simulated. The recovery flow resumes with the same idempotency key and request. There is no connection to a live acquirer.
- Webhooks are delivered at least once. A failed or interrupted acknowledgement can cause re-delivery with the same event ID. Replay is available for dead-letter deliveries.
- Older events already acknowledged without delivery rows because of clock skew require a separate recovery procedure.
- Reconciliation handles capture settlements in one currency per run. It takes an uploaded feed and supports either explicit payment IDs or a dated settlement window. Refund and chargeback settlement feeds are outside this flow.
- Gateway circuit and chaos state and API request metrics are per process. Payment, journal, gateway execution, credential, reconciliation and delivery history are stored in PostgreSQL.
- Migration assigns pre-existing payments and reconciliation runs to the `demo` merchant. Maintain that account mapping when upgrading a prior demo database.

## Local sign-off checklist

- [x] Run the exact lockfile install and dependency audit on a host with registry access.
- [x] Start PostgreSQL and Redis, run migrations, and provision demo and second-merchant users in an isolated database.
- [x] Start the API and worker and confirm their readiness and both worker heartbeats.
- [x] Run the PostgreSQL suites, API smoke, and Playwright browser smoke.
- [x] Verify signed webhook delivery and the mobile dashboard in the live browser smoke.
- [x] Run `npm run test:compose` to start isolated production services and verify the restored journal and operational records.
- [ ] Rehearse backup and restore with pending deliveries, following the [deployment runbook](DEPLOYMENT.md).

## Files changed

The list compares the workspace to the supplied Git bundle head `fb85b62`. A marks an addition, M a modification, and D a removal.

```text
A .dockerignore
A .gitattributes
M .env.example
A .env.production.example
M .github/workflows/ci.yml
M .gitignore
A apps/backend-core/Dockerfile
M apps/backend-core/package.json
M apps/backend-core/README.md
A apps/backend-core/src/api/auth.ts
A apps/backend-core/src/api/http.ts
A apps/backend-core/src/api/operations.ts
A apps/backend-core/src/api/paymentRoutes.ts
M apps/backend-core/src/api/rateLimit.ts
A apps/backend-core/src/api/reconciliation.ts
M apps/backend-core/src/api/server.ts
M apps/backend-core/src/domain/paymentIntent.ts
M apps/backend-core/src/domain/transitions.ts
M apps/backend-core/src/engine/algebra.ts
M apps/backend-core/src/engine/orchestrator.ts
M apps/backend-core/src/engine/paymentIntentRepository.ts
M apps/backend-core/src/engine/redisLayer.ts
A apps/backend-core/src/engine/sqlPaymentOperation.ts
M apps/backend-core/src/events.ts
M apps/backend-core/src/gateway/connector.ts
M apps/backend-core/src/index.ts
M apps/backend-core/src/infra/clients.ts
M apps/backend-core/src/infra/initDb.ts
A apps/backend-core/src/infra/runtimeConfig.ts
A apps/backend-core/src/ledger/accounts.ts
M apps/backend-core/src/ledger/schema.ts
M apps/backend-core/src/main.ts
M apps/backend-core/src/persistence/ledgerDrainer.ts
A apps/backend-core/src/persistence/migrations/001_initial_schema.sql
A apps/backend-core/src/persistence/migrations/002_payment_reliability.sql
A apps/backend-core/src/persistence/migrations/003_webhook_delivery.sql
A apps/backend-core/src/persistence/migrations/004_access_and_operations.sql
D apps/backend-core/src/persistence/schema.sql
M apps/backend-core/src/reconciliation/engine.ts
M apps/backend-core/src/reconciliation/fetcher.ts
M apps/backend-core/src/tools/mockMerchant.ts
A apps/backend-core/src/tools/provisionDashboard.ts
M apps/backend-core/src/tools/seedDemo.ts
M apps/backend-core/src/webhook/dispatcher.ts
A apps/backend-core/src/webhook/lifecycle.ts
M apps/backend-core/src/webhook/signer.ts
A apps/backend-core/src/webhook/transport.ts
M apps/backend-core/src/webhook/worker.ts
M apps/backend-core/tests/api.spec.ts
A apps/backend-core/tests/auth.spec.ts
M apps/backend-core/tests/gateway.spec.ts
M apps/backend-core/tests/orchestrator.spec.ts
A apps/backend-core/tests/payment_reliability.integration.spec.ts
M apps/backend-core/tests/rate_limit.spec.ts
A apps/backend-core/tests/runtime_config.spec.ts
A apps/backend-core/tests/webhook_transport.spec.ts
A apps/backend-core/tests/webhook_worker.spec.ts
A apps/backend-core/tests/webhook.integration.spec.ts
M apps/backend-core/tests/webhook.spec.ts
M apps/frontend-vault/index.html
M apps/frontend-vault/README.md
M apps/frontend-vault/src/api.ts
M apps/frontend-vault/src/App.css
M apps/frontend-vault/src/App.tsx
M apps/frontend-vault/src/components/CardForm.tsx
A apps/frontend-vault/src/components/Management.tsx
M apps/frontend-vault/src/components/ObservabilityConsole.tsx
M apps/frontend-vault/src/components/OpsDashboard.tsx
A apps/frontend-vault/src/components/Payments.tsx
A apps/frontend-vault/src/dashboard.tsx
M apps/frontend-vault/src/index.css
A apps/frontend-vault/src/resources.ts
M apps/frontend-vault/src/settlementCsv.ts
A apps/frontend-vault/vercel.json
M apps/frontend-vault/vite.config.ts
A deploy/Caddyfile
A deploy/postgres/10-application-role.sh
A docker-compose.prod.yml
A docs/DEPLOYMENT.md
A docs/VERIFICATION.md
M package.json
M README.md
M scripts/api-smoke.mjs
M scripts/browser-smoke.cjs
A scripts/compose-smoke.mjs
```

