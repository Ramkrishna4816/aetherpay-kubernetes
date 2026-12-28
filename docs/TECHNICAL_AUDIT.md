# AetherPay technical audit

> Historical record of the code as it was on 14 November 2026. It does not describe the current version. See [VERIFICATION.md](VERIFICATION.md) for the current state and known limitations.

Audited 14 November 2026. Source: supplied `aetherpay-sprint4.3-production-operations-buildfix(1).zip`. The handover names `(2)`, which was not supplied. No assumption was made that the two archives are identical.

## Executive assessment

AetherPay is a functional simulated-payment prototype with a useful domain core, not yet a complete payment operations product or a production payment processor. Its 78 baseline tests pass, but mostly exercise pure functions and mocked infrastructure. The initial frontend does not compile. Several reliability and accounting guarantees in the documentation exceed the implementation.

The correct direction is incremental repair of the modular monolith. Keep Effect, Kysely, PostgreSQL, Redis and React. Do not introduce microservices. All gateway adapters are simulations, including the Stripe, Adyen and Checkout labels. No live provider SDK or provider credentials are used.

## Source comparison and history

GitHub `Ramkrishna4816/aetherpay` was cloned read-only at `f8207367f5ea8ce51527fc643e13b01e06283cc7`. File-content comparison found 36 changed files, 17 ZIP-only files and three Git-only files (before generated build artifacts). Git-only files include Docker Compose, root gitignore and editor settings. The ZIP adds later sprint records, SQL intent persistence, event helpers, rate limiting and observability. Neither source can be silently substituted for the other.

Local branch `audit/reliability-foundation` preserves the GitHub ancestry. Commit `eccb4ed` imports the archive baseline. No remote branch was pushed and no production resource was changed. See `UPSTREAM_COMPARISON.json` for exact file names and hashes.

## Architecture and request paths

- npm workspaces: `apps/backend-core` (Express, Effect, Kysely) and `apps/frontend-vault` (React/Vite).
- HTTP routes construct a request-scoped Redis interpreter for `EngineF` and invoke the domain orchestrator.
- Pure tagged states describe RequiresPaymentMethod → Processing → Authorized → Captured, cancellation and partial/full refunds. RequiresAction exists, but there is no complete 3DS callback flow.
- PostgreSQL holds serialized intent state and indexed status columns. Intent creation and lifecycle events share a transaction.
- Redis supplies request idempotency, a fixed-window write rate limiter and expiring intent mutexes. Circuit breakers and metrics are process-local.
- Capture originally posted a journal in one SQL transaction and then updated state/event in another. Refund used the same unsafe split. This audit's first implementation increment combines them.
- Gateway routing implements prioritized simulated adapters, retry classification, backoff and circuit breakers. No real provider reconciliation/status query exists.
- A SQL event outbox and Redis publishing helper exist. Neither normal startup nor the alternative entry point starts a complete lifecycle-event publisher/consumer/delivery service.
- A separate legacy Redis ledger outbox/drainer exists, including reclaim and malformed-message quarantine. Normal payment orchestration writes SQL directly and never publishes to that stream. Do not describe that drainer as the active canonical accounting path.
- In the supplied baseline, `main.ts` is the documented dev entry point and initializes the DB; `index.ts` starts the legacy drainer with different shutdown behavior. The split must be consolidated.

## Baseline verification

| Check | Observed baseline result |
|---|---|
| Dependency install | `npm ci --ignore-scripts` succeeded; esbuild binary required `npm rebuild esbuild` because installation scripts were deliberately skipped |
| Backend tests | 78/78 passing, 15 suites |
| Backend TypeScript build | Passed |
| Frontend type-check/build | Failed: unused React import and a missing CardForm callback prop |
| Frontend lint | Eight errors |
| Backend lint | No configured script |
| Real PostgreSQL/Redis integration suite | Absent |
| Browser end-to-end suite | Absent |
| Coverage measurement | No coverage report; passing count is not coverage |
| Dependency audit | 22 reported affected packages: 3 critical, 6 high, 13 moderate; counts include transitive/dev dependencies |

`npm audit` findings are a dependency review, not proof of exploitability. The proxy-addr advisory requires a particular proxy trust configuration; this app does not enable trust proxy. Kysely's reported JSON-path and MySQL-literal issues do not match the observed PostgreSQL parameterized query paths. They still require tracked dependency remediation. Sources: https://github.com/advisories/GHSA-jqcg-44mw-7w3h and https://github.com/advisories/GHSA-wmrf-hv6w-mr66. Raw scan evidence is in `dependency-audit-baseline.json`.

## Findings in the supplied baseline, ordered by impact

| Priority | Finding and evidence | Consequence / required action |
|---|---|---|
| P0 | `engine/orchestrator.ts` records ledger then independently sets state | Crash can leave accounting committed with an Authorized/Captured intent. First increment fixes the SQL commit boundary and adds real rollback tests. |
| P0 | `api/server.ts` has no merchant authentication or ownership checks | Anyone with network access can operate known intents and access operational routes. Require scoped credentials and merchant isolation before external exposure. |
| P0 | `engine/idempotency.ts` caches only in Redis, releases failed requests, and uses expiring claims | Redis loss, claim expiry or a crash after external success can allow duplicate external effects. A durable SQL operation journal, provider operation keys and ambiguous-outcome recovery are required. Do not claim exactly-once execution. |
| P0 | Intent mutex TTL is 5 seconds with no renewal/fencing (`orchestrator.ts`, `redisLayer.ts`) | Gateway work can outlive the lock. First increment adds stale-state protection for SQL commits, but does not eliminate external double effects. |
| P0 | Ledger tables have no immutability triggers or database balance constraint | Validated application writes can be bypassed by direct SQL or a future code path. Enforce append-only roles/triggers and deferred balance checks. |
| P0 | All payment currencies share USD-seeded account IDs | Account totals mix currencies. Introduce currency-scoped accounts and explicit migration of historical postings. No automatic conversion or fabricated exchange rates. |
| P1 | Per-refund fee rounding (`ledger/refund.ts`) | Split refunds can leave platform fees after a full refund. Fixed using cumulative rounding; zero merchant legs are omitted. |
| P1 | Reconciliation filters description `Customer capture split:%`, while active writes use `Customer payment settlement` | Genuine captures disappear from matching. Fixed to use canonical capture IDs and join currency from intent. |
| P1 | Reconciliation aggregates mixed currencies and compares an upload against all history | First increment rejects mixed-currency uploads and scopes internal records to that currency. Still needs explicit date/settlement-batch boundaries, refund/chargeback settlement support and consistent duplicate variance accounting. |
| P1 | Most HTTP handlers inspect `_tag` on rejected `Effect.runPromise` values | Effect wraps failures; expected 404/409 conditions become 500s. Fixed by preserving typed errors via Either at the Promise boundary. |
| P1 | `BigInt` directly accepts booleans, hexadecimal strings and rounded JSON numbers | Invalid amounts may be accepted or fail late at SQL. Fixed with exact decimal/precision validation and numeric DB limits. |
| P1 | Webhook delivery tables are unused; worker module only exports helpers | No running lifecycle delivery, durable retry schedule, endpoint ownership, durable deduplication or operator replay. Must implement and verify worker end-to-end. |
| P1 | `webhook/dispatcher.ts` has no timeout or redirect restriction; 4xx returns a status as success | Potential hung worker and misleading terminal delivery state; before configurable endpoints add SSRF defenses and persisted outcome classification. |
| P1 | Transport error can leave authorization in Processing | Needs explicit unknown-outcome handling and provider status recovery. RequiresAction also lacks completion API. |
| P1 | Two independent schema definitions (`initDb.ts`, `schema.sql`) differ in foreign keys and timestamps | Fresh installs can differ; CREATE IF NOT EXISTS is not a migration strategy. Consolidate, version and test migrations. |
| P1 | HTTP errors return raw storage exceptions; logging redaction helper is not universally applied | Internal details can leak. Standardize public errors, structured logs and correlation context. |
| P1 | No bounded graceful shutdown in normal startup | Drain HTTP before closing workers and connections, with a deadline and tested shutdown behavior. |
| P2 | Legacy drainer starts its group at `$`; poison validation does not validate individual legs | Pre-existing messages may be skipped, and structurally valid but invalid journals can loop. Scope as legacy until separately repaired/tested. |
| P2 | `verifyLedgerIntegrity` loads every posting into memory and originally treated empty journals as healthy | First increment flags empty journals; use aggregate/paginated auditing for scale. |
| P2 | Metrics and circuit breakers are process-local; transient retry map is process-local | No cross-replica operational truth or measured throughput claim. Add durable metrics/export and explicitly scoped dashboards. |
| P2 | No tested clean install, Compose in ZIP, CI, API specification or useful frontend README | Add reproducible setup, CI with real services, contract documentation and demo script. |

## Frontend assessment

The baseline has three views: a simulated checkout form, chaos controls/traces, and an educational ledger editor plus clearing-file upload. It is more than the Vite starter, but not an operations dashboard.

Critical UI defects: the form collects PAN/CVC-like data despite having no tokenization service, claims PCI-DSS Level 1, labels authorization as settlement, never calls the parent callback, and fabricates a fallback transaction ID. The CSV handler ignores bytes and creates two fixed rows. Educational ledger rows are not labelled as demo data. Chaos controls swallow errors. Tailwind utility classes have no installed/working Tailwind processing.

The first increment replaces card entry with explicit simulated tokens, wires capture/cancel/refund controls, retains keys across uncertain action responses, labels educational data, parses the documented CSV format, submits reconciliation and displays errors. It repairs type/lint failures and replaces unstyled chaos markup with existing CSS. Missing product modules remain: persisted payment list/search/detail, actual journal explorer, merchants/credentials, webhook delivery logs, reconciliation history and system health. These must come from API data, not invented metrics.

## Implementation plan and acceptance gates

1. **Financial correctness foundation:** atomic journal/state/event commit; concurrent stale-state rejection; refund rounding; reconciliation inclusion; strict money validation and typed errors. Gate: actual PostgreSQL rollback/concurrency tests plus existing suite.
2. **Durable operation model:** persist operation ID, request fingerprint, result, provider key and unknown/pending/failed/completed states in PostgreSQL; use DB concurrency control and recovery. Gate: concurrent requests, expired Redis lease, Redis restart, process kill before/after provider result, and lost HTTP response produce no extra financial operation with the simulator's durable provider model.
3. **Accounting and migrations:** currency/account/merchant partitioning, versioned migrations, append-only journal, deferred balance checks, validation at every writer. Gate: direct SQL invalid writes rejected, fresh install/upgrade tested, split/full refunds conserve each account in each currency.
4. **Access boundary:** scoped hashed API keys, merchant ownership on every intent/query, operator role for chaos/reconciliation, safe CORS and consistent error/log policy. Gate: cross-merchant negative tests, key rotation/revocation, no secrets in logs, fail-closed deployment configuration.
5. **Events and recovery:** integrate SQL outbox publisher plus consumer; durable delivery attempts, retry scheduling/backoff, timeout, DLQ and replay; authenticate/validate endpoint registration. Gate: restart each worker at publish/send/ACK boundaries, prove at-least-once delivery and stable event IDs; no exactly-once claim.
6. **Operations product:** payment list/detail and actions, ledger explorer, merchant/key workflows, delivery logs, reconciliation history, measured health. Keep educational laboratory as a clearly separate view. Gate: responsive browser scenarios and keyboard/error/loading/empty-state checks against actual backend.
7. **Release reproducibility:** clean Compose install, one bootstrap path, migration command, CI services, API docs, benchmark method/results, backup/restore and incident runbooks, screenshots and interview walkthrough. Gate: fresh-clone exercise and restore drill pass; dependency findings fixed or documented with applicability and constraints.

## Definition of completion

Completion requires all seven gates above, not a green compiler. Required evidence: every lifecycle branch (including challenge/unknown outcomes), concurrency and fault-injection results, balanced currency-specific append-only accounting, end-to-end event retries and restart recovery, tenant isolation, browser workflows, reproducible installation, passing builds/lint, vulnerability review, and honest simulator limitations. No PCI certification, real processing capability, exactly-once delivery or throughput guarantee may be claimed without corresponding evidence.

See `IMPLEMENTATION_STATUS.md` for post-audit changes and actual verification. This audit describes the supplied baseline; later fixes do not erase the remaining findings.
