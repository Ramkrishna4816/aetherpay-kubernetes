# Sprint 4.1 — Database & Transaction Scalability

## Goal
Improve PostgreSQL connection management, query efficiency, and database indexing without changing payment or ledger semantics.

## Changes
- Centralized PostgreSQL pool configuration in `src/infra/dbConfig.ts`.
- Configurable pool size, idle timeout, connection timeout, and connection max-use rotation.
- Reused the canonical PostgreSQL pool for the API and ledger drainer instead of creating a second pool.
- Kept a dedicated blocking Redis connection for the Redis Streams drainer.
- Added indexes for payment status/time queries, payment updates, journal intent/posting time, posting-line transaction lookup, and unpublished event scans.
- Optimized reconciliation settlement loading with database-side aggregation instead of materializing every posting line in Node.js.
- Added database scalability configuration tests.

## Configuration
Optional environment variables:
- `PG_POOL_MAX` (default `20`)
- `PG_IDLE_TIMEOUT_MS` (default `30000`)
- `PG_CONNECTION_TIMEOUT_MS` (default `5000`)
- `PG_MAX_USES` (default `10000`)

## Verification
Run from the repository root:

```bash
npm install
npm test
npm run build
```

Expected baseline after the new tests: 72 tests passing with a clean TypeScript build.
