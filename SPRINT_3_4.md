# AetherPay Sprint 3.4 — Observability & Hardening

Built on the verified Sprint 3.3 baseline (66/66 tests, clean TypeScript build on the user's machine).

## Added

- Request correlation IDs via `X-Request-Id` with safe character/length validation.
- Response correlation header on every request.
- Security response headers: `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Cache-Control`.
- `x-powered-by` disabled.
- Configurable CORS allowlist via `CORS_ORIGIN` (comma-separated origins); legacy permissive behavior remains when unset.
- `/ready` dependency readiness endpoint for PostgreSQL + Redis.
- `/metrics` lightweight runtime metrics endpoint.
- Gateway retry, failover, and circuit-breaker trip counters.
- Webhook failure counter.
- Reconciliation discrepancy counter.
- Recursive sensitive-field redaction helper for safe diagnostic logging.
- Production guard for chaos mutation endpoint using `AETHERPAY_CHAOS_TOKEN` and `X-Aether-Chaos-Token`.
- Three observability/hardening unit tests.

## Dependency policy

No `npm audit fix --force` was applied. Dependency upgrades are intentionally deferred until the vulnerability tree is reviewed, so payment behavior is not changed by an uncontrolled major-version upgrade.

## Expected verification

On a normal installed dependency tree:

```bash
npm install
npm test
npm run build
```

Expected test count: 69 (66 baseline + 3 new observability tests).
