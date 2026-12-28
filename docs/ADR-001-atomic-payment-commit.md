# ADR 001: Commit local financial state as one unit

Status: implemented in the audit correctness increment.

The existing orchestrator posted capture/refund journals before persisting the corresponding payment state. Separate successful transactions allowed contradictory durable records after a crash.

Keep the domain algebra and orchestration order. In the request-scoped Redis interpreter, journal methods now stage immutable journal values. `setState` passes those journals, the lifecycle event and the previously observed state to the SQL payment repository. The repository locks the intent row, rejects a stale snapshot, validates journals, inserts postings, updates state and appends the event inside one transaction. It clears staging only after successful commit.

This avoids a rewrite of the domain tests and makes the canonical live write path atomic. Staging is request-local; an interpreter must not be shared across requests. The standalone ledger repository remains available for its existing uses and tests, but is no longer used to prematurely commit the canonical payment journal.

The change does not promise atomicity with an external provider. The gateway response still precedes the database transaction. Provider-operation idempotency, durable operation IDs and unknown-result recovery are mandatory follow-up work. Likewise, a stale-state rejection prevents a stale local commit but cannot prevent an external operation already dispatched by an expired Redis lease holder.

Evidence: real PostgreSQL tests inject a failing event insert and check that journal/state both roll back; concurrent writers from one snapshot yield one commit; normal captures produce a journal, event and reconcilable intent.
