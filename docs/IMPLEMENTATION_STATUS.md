# Implementation status — 14 November 2026

> Historical record. The blockers below have since been addressed. See [VERIFICATION.md](VERIFICATION.md) for the current state.

## Delivered in this increment

- Audited supplied archive and compared file contents with GitHub HEAD; retained upstream history on `audit/reliability-foundation`.
- Atomic capture/refund journal + payment-state + event commits with observed-state checks under a PostgreSQL row lock.
- Cumulative fee rounding, including tiny refund segments that reverse one fee unit without an invalid zero posting.
- Reconciliation discovers canonical captures and retrieves currency; rejects invalid or mixed-currency inputs; empty journal integrity checks fail.
- Strict positive decimal minor units (up to NUMERIC(20,0)); unsafe JS numbers and coercible non-amounts rejected.
- Typed Effect failures mapped correctly across the HTTP boundary; asynchronous route failures forwarded to Express error handling; malformed JSON yields JSON errors.
- Bounded chaos settings and simulated-token validation; stricter webhook timestamp/signature parsing.
- Payment sandbox uses tokens, supports capture/cancel/refund, reports authorization truthfully and collects no card details. Removed PCI/OpenTelemetry claims unsupported by implementation.
- CSV ingestion reads actual file contents and calls reconciliation; educational ledger labelled as demo data. Frontend builds and lints.
- Relative API client + Vite proxy, root full-project build command, local Compose infrastructure, environment example, CI configuration, lifecycle seed and API/browser smoke scripts.
- Normal startup binds loopback by default and drains HTTP with a bounded shutdown before closing clients.
- Targeted compatible dependency refresh (proxy-addr, body-parser, qs and related transitive packages); no forced major upgrade. Baseline audit: 22; subsequent scan: 19 (2 critical, 3 high, 14 moderate). Remaining advisories include development tooling and Kysely; not cleared for deployment.

## Verification evidence

| Check | Result |
|---|---|
| Original baseline | 78 passing tests; backend build passed; frontend build/lint failed |
| Updated unit/API-mock tests | 100 passed |
| Real PostgreSQL 17.11 tests | 3 passed: rollback when outbox event insertion fails; complete successful commit/reconciliation; competing stale writers |
| Live API smoke with PostgreSQL and Redis 8 | Passed authorization, capture, identical replay, partial/full refund, cancellation, persisted reconciliation and integrity |
| Frontend production build | Passed |
| Frontend lint | Passed |
| Backend TypeScript/full build | Passed after final correction |
| Browser execution | Blocked: Chromium startup requires Unix sockets denied in this environment. Script exists; not counted as passed. |
| Docker Compose and GitHub Actions execution | Not run here; configuration supplied, not claimed verified |
| Performance/load testing | Not performed; no throughput claim |

Integration tests require `TEST_DATABASE_URL` and explicitly skip without it. The default 100-test run must not be represented as the 103-test real-database run. Tests append generated fixtures only to the disposable test database. API smoke performs actual simulated transactions; run only in a development environment.

## Remaining release blockers

1. Merchant authentication, scoped credentials, ownership checks and operator permissions.
2. Durable SQL operation journal and provider idempotency/recovery across Redis loss, expired locks, process crashes and uncertain provider results.
3. Currency-separated accounts, append-only database enforcement, deferred balance constraints and versioned migrations.
4. Running outbox/webhook service with durable retries, deduplication, DLQ/replay, endpoint security and restart tests.
5. Unknown authorization recovery and complete challenge flow.
6. Full operations dashboard (persisted lists/details, merchants, ledger, delivery logs, reconciliation history, health), browser verification and responsive QA.
7. Remaining dependency remediation, backend lint, CI execution, clean Compose install, backup/restore and measured performance.

See `TECHNICAL_AUDIT.md` for priority order, evidence and acceptance gates. This is the completed audit plus the first implementation increment, not completion of the entire product.

## Reproduce

From repository root:

```bash
npm ci
npm run build
npm run lint
npm test
# Use a disposable PostgreSQL database:
TEST_DATABASE_URL=postgres://aether_user:aether_password@localhost:5432/aetherpay_test npm test
# With API, frontend, PostgreSQL and Redis running:
npm run test:smoke
npx playwright install chromium
npm run test:browser
```

The source branch is local. No deployment or remote push was performed. The delivered archive includes source and a Git bundle; to recover history, use `git clone aetherpay-history.bundle aetherpay-with-history` from the extracted archive directory. `audit-changes.patch` contains this increment relative to the imported archive baseline.
