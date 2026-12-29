# AetherPay

[![AetherPay verification](https://github.com/Ramkrishna4816/aetherpay-kubernetes/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Ramkrishna4816/aetherpay-kubernetes/actions/workflows/ci.yml)

AetherPay is a simulated payment operations application. The React dashboard talks to an Express API. PostgreSQL stores payments, journal entries, operations, reconciliation runs, credentials and the webhook queue. Redis coordinates request rate limits. It runs locally with Docker Compose, or on a server with Kubernetes or Compose. All payments are simulated.

## Local startup

Use Node.js 22.12 or newer, npm and Docker Compose. Clone the repository and run the following from its folder. On Windows PowerShell, use `npm.cmd` if the local execution policy blocks `npm.ps1`.

```powershell
Copy-Item .env.example .env
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Put the generated value in `WEBHOOK_ENCRYPTION_KEY` in `.env`. The same value must be used by the API and worker. Keep this file outside source control.

```powershell
npm.cmd ci
docker compose up -d --wait postgres redis
npm.cmd run build
node --env-file=.env apps/backend-core/dist/infra/initDb.js
$env:DASHBOARD_PASSWORD = Read-Host "Choose a local dashboard password (at least 16 characters)"
node --env-file=.env apps/backend-core/dist/tools/provisionDashboard.js local_admin demo system_admin
Remove-Item Env:DASHBOARD_PASSWORD
node --env-file=.env apps/backend-core/dist/main.js
```

The Bash equivalent of `Copy-Item` is `cp`. Use `npm` in Bash. Set and clear the provisioning password with `read -rs DASHBOARD_PASSWORD; export DASHBOARD_PASSWORD` and `unset DASHBOARD_PASSWORD`.

Keep the backend running. In a separate root terminal run `npm run dev:frontend` and open `http://localhost:5173`. Sign in as `local_admin` with the password you chose. The backend `APP_ROLE=all` runs the API and both webhook loops on the same process locally. To use separate local processes, run this instead in two terminals:

```powershell
# API terminal
$env:APP_ROLE = 'api'
node --env-file=.env apps/backend-core/dist/main.js
# Worker terminal
$env:APP_ROLE = 'worker'
$env:PORT = '3001'
node --env-file=.env apps/backend-core/dist/main.js
```

The default dev Compose publishes PostgreSQL and Redis on loopback for the host Node processes. If something else already uses ports 5432 or 6379, stop it first or point `.env` at it. Stop the processes with Ctrl+C and run `docker compose stop` to halt the containers while keeping their data.

## Demo access

With `DEMO_MODE=true`, the setting in `.env.example`, the sign-in page offers **Explore the live demo**. It opens a private sandbox with sample data for four hours. No username or password is involved. The Guide page suggests what to try.

## Local acceptance

1. Open System Health and verify PostgreSQL, Redis, and the two worker heartbeats. Request and circuit metrics are scoped to the current API process.
2. Open Webhooks and register `http://127.0.0.1:4001/api/webhook`. The dev configuration explicitly allows this exact address. Copy the signing secret when it appears. In a third terminal set `$env:MERCHANT_WEBHOOK_SECRET = Read-Host 'Paste the webhook signing secret'` and run `node apps/backend-core/dist/tools/mockMerchant.js`.
3. Create a USD payment for `100` minor units. Authorize it with `tok_visa_valid`, then capture it. Search by payment ID and confirm that the detail shows the gateway transaction ID. In the ledger, filter by that payment ID and check that the journal balances.
4. Refund `33` minor units, then refund the remainder. Inspect the two refund journals and the payment’s refunded amount. Authorize and cancel a second payment. Use `tok_3ds` on a third payment to exercise the simulated challenge, or `tok_unknown` and the retry control to recover an interrupted response.
5. In Reconciliation, import a CSV with the following header and row. Replace the two identifiers with the captured payment ID and its gateway transaction ID. The `3` fee applies to a capture of `100` minor units.

   ```csv
   acquirer_tx_id,intent_id,gross_amount,fee_amount,currency
   YOUR_GATEWAY_TRANSACTION_ID,YOUR_PAYMENT_ID,100,3,USD
   ```

   Run reconciliation, open the saved run, and verify the match. Repeat with a different fee to inspect a discrepancy.
6. In Webhooks, inspect delivered events and attempt history. The receiver logs verified event IDs. Register the endpoint before creating payments so its eligible events are queued.
7. Create a read-only API key, confirm it is revealed once, and revoke it. Sign out and verify that administrative pages require a new session.

## Verification commands

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd run lint
# A disposable database on the local PostgreSQL server, whose account may create databases
$env:TEST_DATABASE_URL = 'postgres://aether_user:aether_password@127.0.0.1:5432/aetherpay_test'
npm.cmd test
npx.cmd playwright install chromium
npm.cmd run test:acceptance
npm.cmd run test:compose
$env:VITE_API_BASE_URL = 'https://api.example.test'
npm.cmd run build --workspace=frontend-vault -- --mode vercel
Remove-Item Env:TEST_DATABASE_URL,Env:VITE_API_BASE_URL
```

`npm run test:acceptance` creates its own database, starts the built API, worker and frontend with the deployed security headers, runs the API, dashboard and demo browser suites, and removes the database.

To run one suite against a stack you started yourself, use `test:smoke`, `test:browser` or `test:demo`. Set `SMOKE_USERNAME` and `SMOKE_PASSWORD` for the first two. Run live smoke with PostgreSQL, Redis, the backend and the frontend active. Set `SMOKE_OTHER_USERNAME` and `SMOKE_OTHER_PASSWORD` to check a second account provisioned under a different merchant as `merchant_admin`. To include live delivery in browser tests, set `SMOKE_WEBHOOK_URL` to the address of a running test receiver that returns 2xx. Use a disposable test database for `TEST_DATABASE_URL` before `npm test`. The integration suites use temporary schemas or fixtures in that database.

Run `npm run test:compose` to test the production API and worker on a local Linux Docker engine. It starts a disposable project with generated credentials, runs the API and tenant-isolation checks, rehearses PostgreSQL backup and restore, and validates Caddy's configuration. It publishes no ports and removes its test containers, volumes, and backend image when it finishes. The CI Compose job runs the same command.

## Deployment and scope

There are three ways to host it:

- **Kubernetes:** a Helm chart for single-node K3s, with automatic HTTPS, updates without downtime, rollback and backups. See the [deployment guide](docs/KUBERNETES.md), [architecture diagram](docs/ARCHITECTURE.md) and [demonstration guide](docs/KUBERNETES_DEMO.md). `npm run test:k8s` tests it on a disposable cluster and needs only Docker and Node.
- **Railway and Vercel:** a free demo, prepared and rehearsed locally but not deployed. See the [deployment plan](HOSTING_DEPLOYMENT_PLAN.md) and [Railway configuration](docs/RAILWAY.md). `npm run test:railway` rehearses it.
- **Docker Compose with Vercel:** described below.

GitHub Actions checks every push, publishes scanned AMD64 and ARM64 images from `main`, and deploys only when someone runs the deploy workflow. No public deployment exists yet, and the published images are [private for now](docs/KUBERNETES.md#published-images).

The [deployment runbook](docs/DEPLOYMENT.md) contains the Vercel settings, environment reference, Compose and HTTPS commands, and the public demo settings. [Backup, rollback and recovery](docs/RECOVERY.md) and [DigitalOcean Bangalore](docs/DEPLOY_DIGITALOCEAN.md) have their own guides. [Verification](docs/VERIFICATION.md) records what was tested, including the GitHub Actions run, and what was not. The [technical audit](docs/TECHNICAL_AUDIT.md), earlier [implementation status](docs/IMPLEMENTATION_STATUS.md), and numbered sprint files describe the imported baseline.

All gateway adapters are simulators. The challenge is a simulated action and the webhook delivery contract is at least once. A merchant should deduplicate by the stable webhook event ID. The system uses manual settlement uploads for capture reconciliation. Gateway circuit and chaos state are kept per merchant in the API process and reset with it, as do API request counters. No production deployment is part of the local acceptance workflow.
