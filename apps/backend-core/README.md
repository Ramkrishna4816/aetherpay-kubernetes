# AetherPay backend

Use the root [README](../../README.md) for local startup and the [deployment runbook](../../docs/DEPLOYMENT.md) for the production API and worker. `src/main.ts` is the shared process entry point. The migration CLI applies checked-in SQL migrations from `src/persistence/migrations`. The active webhook publisher materializes SQL deliveries from `payment_events`. The delivery worker signs each request, leases due deliveries, and stores attempts in PostgreSQL.

| API | Purpose |
| --- | --- |
| `POST /api/auth/login` | Exchange `{username,password}` for a dashboard bearer session. |
| `GET` or `DELETE /api/auth/session` | Inspect or revoke the session. |
| `POST /api/v1/payment-intents` | Create `{amount:"100",currency:"USD"}`. |
| `GET /api/payment-intents`, `GET /api/v1/payment-intents/:id` | Filter by search, status or currency and inspect a merchant's payment details. |
| `POST /api/v1/payments/:id/confirm` | Authorize with a simulated instrument such as `{token:"tok_visa_valid"}`. |
| `POST /api/v1/payment-intents/:id/challenge` | Resolve a simulated challenge with `{approved:true}` or `{approved:false}`. |
| `POST /api/v1/payment-intents/:id/capture`, `/cancel`, `/refunds` | Capture or cancel an authorization, or refund `{amount:"33"}` or `{}` for the remainder. |
| `GET /api/operations/overview`, `/api/ledger`, `/api/gateways`, `/api/health/details` | Merchant operations views, ledger postings, traces and service health. |
| `GET /api/v1/chaos/status`, `POST /api/v1/chaos/update` | System-admin simulator controls. |
| `POST /api/v1/reconciliation/run`, `GET /api/reconciliation/runs`, `GET /api/reconciliation/runs/:id` | Run and inspect a merchant's reconciliation reports. |
| `GET /api/v1/reconciliation/ledger-integrity` | Check the merchant's journal balance. |
| `GET` or `POST /api/webhooks/endpoints`, `PATCH /api/webhooks/endpoints/:id` | List, register or change endpoint activation. |
| `GET /api/webhooks/deliveries`, `GET /api/webhooks/deliveries/:id`, `POST /api/webhooks/deliveries/:id/replay` | Inspect delivery and attempt history or retry dead letters. |
| `GET` or `POST /api/credentials`, `DELETE /api/credentials/:id` | List, create or revoke merchant credentials. |
| `GET /live`, `GET /health`, `GET /ready`, `GET /metrics` | Liveness without dependency checks, health, readiness, and system-admin process metrics. |

All payment writes require an `Idempotency-Key` of 8–255 visible ASCII characters. For a lost or uncertain response, send the same key and request. Reusing the key with different inputs produces a conflict. PostgreSQL maintains the operation and any simulator reply through a process restart. Different operations on one payment are serialized.

State and journal amounts use exact decimal strings in minor units. Reconciliation accepts one currency per run and uses the payment IDs in the feed as its default comparison set. To detect missing captures in a period, add a UTC `window: {start,end}` and a `settledAt` timestamp to each feed record. The window includes the start and excludes the end.

# Historical sprint notes

This document records Sprint 3.2 design intent. For verified current behavior and known gaps, use the root README and `docs/TECHNICAL_AUDIT.md`. The webhook helpers described below are not a complete running delivery service.

# AetherPay Backend — Sprint 3.2

## Reliable Events & Webhooks

Sprint 3.2 upgrades the payment lifecycle from state persistence plus best-effort webhooks to a durable event pipeline.

### Lifecycle events

The canonical event types are:

- `payment.created`
- `payment.authorized`
- `payment.captured`
- `payment.cancelled`
- `payment.partially_refunded`
- `payment.refunded`
- `payment.failed`

Every PaymentIntent creation/state transition is recorded as a durable `payment_events` row. State changes and their corresponding lifecycle event are written in the same PostgreSQL transaction.

### Event pipeline

```text
Payment Operation
      |
      v
PostgreSQL PaymentIntent + payment_events
      |
      v
Pending Event Publisher
      |
      v
Redis Stream: aetherpay:payment-events
      |
      v
Webhook Worker
      |
      v
Merchant Endpoint
```

A published event carries its stable `eventId`, lifecycle type, intent ID, and JSON payload. The publisher marks the event as published only after Redis accepts it. A crash between those operations can cause a duplicate stream entry; consumers should therefore deduplicate by `eventId`.

### Webhook reliability

Webhook requests now include:

- `X-Aether-Signature` — HMAC SHA-256 signature
- `X-Aether-Event-Id` — stable event identifier

Retry policy:

- Network errors: retry with exponential backoff.
- HTTP 5xx: retry with exponential backoff.
- HTTP 4xx: no retry; treated as a permanent merchant-side response.

Existing five-minute signature timestamp protection remains enabled.

### Database migration

This sprint originally used a standalone schema file. The current migration runner creates:

- `payment_events`
- `webhook_endpoints`
- `webhook_deliveries`

The event table is the core Sprint 3.2 outbox. The endpoint/delivery tables provide the persistence layer for the next webhook-worker integration.

### Verification

From the repository root:

```bash
npm install
npm test
npm run build
```

Sprint 3.1 had 61 tests. Sprint 3.2 adds five focused tests, for a target of **66 tests**.
