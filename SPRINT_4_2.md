# AetherPay Sprint 4.2 — Distributed Architecture

Built from the verified Sprint 4.1 baseline.

## Changes

- Redis Streams ledger drainer now uses consumer-group pending recovery with `XAUTOCLAIM`.
- A worker reclaims abandoned messages after `claimIdleMs` (default 30 seconds), then falls back to new `XREADGROUP ... >` messages.
- Worker identity can be supplied with `AETHERPAY_WORKER_ID`; otherwise the process PID is used.
- Dedicated blocking Redis connection from Sprint 4.1 remains in place.
- Existing SQL transaction + idempotent insert + XACK ordering is preserved.
- Existing SIGINT/SIGTERM graceful shutdown interrupts the worker fiber before closing HTTP/Redis/Postgres resources.
- Added tests for abandoned-message recovery and normal new-message consumption.

## Multi-worker model

Multiple worker processes share the same Redis consumer group. Redis assigns new messages across consumers, while `XAUTOCLAIM` allows another live worker to recover pending messages left by a crashed/stopped consumer.

## Environment

Optional:

`AETHERPAY_WORKER_ID=worker-1`

The worker ID should be unique per running worker instance.

## Verification

Expected local result after `npm install`, `npm test`, and `npm run build`:

- 74 tests
- clean TypeScript build
