# Sprint 4.3 — Production Operations & Backpressure

## Included
- Redis-backed shared fixed-window rate limiting for write endpoints (`API_WRITE_RATE_LIMIT`, `API_WRITE_RATE_WINDOW_MS`). The limiter fails closed with HTTP 503 if Redis cannot enforce the policy.
- Standard `RateLimit-*` headers, HTTP 429 and `Retry-After` when the request quota is exceeded.
- Redis Stream dead-letter quarantine for malformed/missing outbox payloads. The source message is acknowledged only after the DLQ write succeeds.
- Configurable bounded drainer batch size, blocking timeout, and claim idle time (`AETHERPAY_DRAINER_BATCH_SIZE`, `AETHERPAY_DRAINER_BLOCK_MS`, `AETHERPAY_DRAINER_CLAIM_IDLE_MS`). Batch size is capped at 200.
- Valid financial events that fail accounting invariants are deliberately *not* sent to the DLQ or acknowledged: they remain pending for investigation, avoiding silent loss of financial data.

## Environment
```bash
API_WRITE_RATE_LIMIT=60
API_WRITE_RATE_WINDOW_MS=60000
AETHERPAY_DRAINER_BATCH_SIZE=50
AETHERPAY_DRAINER_BLOCK_MS=2000
AETHERPAY_DRAINER_CLAIM_IDLE_MS=30000
```

## Verification
Run from the repository root:
```bash
npm install
npm test
npm run build
```
The isolated build environment did not have a complete dependency tree, so a full Vitest/TypeScript build has not been claimed here. Verify on the same local environment used for Sprint 4.2.
