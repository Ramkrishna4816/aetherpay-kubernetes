import assert from "node:assert/strict";

const base = process.env.API_BASE_URL ?? "http://127.0.0.1:3000";
const username = process.env.SMOKE_USERNAME;
const password = process.env.SMOKE_PASSWORD;
assert(username && password, "Set SMOKE_USERNAME and SMOKE_PASSWORD to a provisioned dashboard account.");

async function call(path, { method = "GET", body, key, token, origin } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(origin ? { Origin: origin } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(25_000),
  });
  return { status: response.status, data: response.status === 204 ? undefined : await response.json() };
}

function expectStatus(result, status) {
  assert.equal(result.status, status, result.data?.code ?? result.data?.status);
  return result.data;
}

const login = (name, secret) => call("/api/auth/login", { method: "POST", body: { username: name, password: secret } });
const { token } = expectStatus(await login(username, password), 200);
const get = (path) => call(path, { token });
const post = (path, body, key = crypto.randomUUID()) => call(path, { token, body, key, method: "POST" });
const intents = "/api/v1/payment-intents";
const confirm = (id, instrument = "tok_visa_valid", key) => post(`/api/v1/payments/${id}/confirm`, { token: instrument }, key);
const create = (amount, currency = "USD", key) => post(intents, { amount, currency }, key);

expectStatus(await call("/ready"), 200);
expectStatus(await call("/api/operations/overview"), 401);
expectStatus(await call("/api/v1/chaos/status", { origin: "https://unapproved-origin.example" }), 403);
expectStatus(await login(username, "incorrect test password"), 401);
expectStatus(await get("/api/auth/session"), 200);

const createKey = crypto.randomUUID();
const created = expectStatus(await create("100", "USD", createKey), 201);
assert.deepEqual(expectStatus(await create("100", "USD", createKey), 201), created);
expectStatus(await create("101", "USD", createKey), 409);
const id = created.id;
const authorization = expectStatus(await confirm(id), 200);
assert.equal(authorization.status, "AUTHORIZED");
const captureKey = crypto.randomUUID();
const capture = expectStatus(await post(`${intents}/${id}/capture`, {}, captureKey), 200);
assert.equal(capture.status, "CAPTURED");
assert.deepEqual(expectStatus(await post(`${intents}/${id}/capture`, {}, captureKey), 200), capture);
const competing = await Promise.all([
  post(`${intents}/${id}/refunds`, { amount: "60" }),
  post(`${intents}/${id}/refunds`, { amount: "60" }),
]);
assert.deepEqual(competing.map(item => item.status).sort(), [200, 409]);
const full = expectStatus(await post(`${intents}/${id}/refunds`, {}), 200);
assert.equal(full.status, "REFUNDED");
assert.equal(full.refundedAmount, "100");

const cancelled = expectStatus(await create("100", "EUR"), 201);
await confirm(cancelled.id);
assert.equal(expectStatus(await post(`${intents}/${cancelled.id}/cancel`, {}), 200).status, "CANCELLED");
const recovered = expectStatus(await create("75", "GBP"), 201);
const unknownKey = crypto.randomUUID();
assert.equal(expectStatus(await confirm(recovered.id, "tok_unknown", unknownKey), 503).code, "gateway_outcome_unknown");
expectStatus(await confirm(recovered.id, "tok_unknown"), 409);
assert.equal(expectStatus(await confirm(recovered.id, "tok_unknown", unknownKey), 200).status, "AUTHORIZED");
const challenged = expectStatus(await create("250", "INR"), 201);
assert.equal(expectStatus(await confirm(challenged.id, "tok_3ds"), 200).status, "ACTION_REQUIRED");
assert.equal(expectStatus(await post(`${intents}/${challenged.id}/challenge`, { approved: true }), 200).status, "AUTHORIZED");

const search = expectStatus(await get(`/api/payment-intents?search=${id}&status=Refunded&currency=USD`), 200);
assert.deepEqual(search.payments.map(item => item.id), [id]);
const ledger = expectStatus(await get(`/api/ledger?paymentIntentId=${id}`), 200);
assert(ledger.entries.length >= 6 && ledger.entries.every(entry => entry.currency === "USD"));
assert.equal(expectStatus(await get("/api/v1/reconciliation/ledger-integrity"), 200).issueCount, 0);
const report = expectStatus(await post("/api/v1/reconciliation/run", { settlementRecords: [
  { intentId: id, acquirerTxId: authorization.gatewayTransactionId, grossAmount: "100", feeAmount: "3", currency: "USD" },
  { intentId: "pi_smoke_unmatched", acquirerTxId: "unmatched_fixture", grossAmount: "20", feeAmount: "0", currency: "USD" },
] }), 200);
assert.equal(report.matchedCount, 1);
assert.equal(report.discrepancyCount, 1);
assert.equal(expectStatus(await get(`/api/reconciliation/runs/${report.runId}`), 200).discrepancies[0].reason, "UNMATCHED_GATEWAY");
assert(expectStatus(await get("/api/reconciliation/runs"), 200).runs.some(item => item.runId === report.runId));
for (const path of ["/api/operations/overview", "/api/gateways", "/api/health/details", "/api/webhooks/endpoints", "/api/webhooks/deliveries"]) {
  expectStatus(await get(path), 200);
}

const key = expectStatus(await post("/api/credentials", { label: "Smoke read key", scope: "payments:read" }), 201);
assert(key.token.startsWith("apk_"));
assert(!JSON.stringify(expectStatus(await get("/api/credentials"), 200)).includes(key.token));
expectStatus(await call(`${intents}/${id}`, { token: key.token }), 200);
expectStatus(await call("/api/credentials", { token: key.token }), 403);
expectStatus(await call(intents, { method: "POST", token: key.token, body: { amount: "1", currency: "USD" } }), 403);
expectStatus(await call(`/api/credentials/${key.id}`, { method: "DELETE", token }), 204);
expectStatus(await call(`${intents}/${id}`, { token: key.token }), 401);

if (process.env.SMOKE_OTHER_USERNAME && process.env.SMOKE_OTHER_PASSWORD) {
  const other = expectStatus(await login(process.env.SMOKE_OTHER_USERNAME, process.env.SMOKE_OTHER_PASSWORD), 200).token;
  expectStatus(await call(`${intents}/${id}`, { token: other }), 404);
  expectStatus(await call(`${intents}/${id}/refunds`, { method: "POST", token: other, body: {}, key: crypto.randomUUID() }), 404);
  assert.equal(expectStatus(await call(`/api/ledger?paymentIntentId=${id}`, { token: other }), 200).entries.length, 0);
  expectStatus(await call(`/api/reconciliation/runs/${report.runId}`, { token: other }), 404);
  expectStatus(await call("/api/v1/chaos/status", { token: other }), 403);
  expectStatus(await call("/api/auth/session", { method: "DELETE", token: other }), 204);
  console.log("Tenant-isolation and role smoke checks passed.");
}

if (expectStatus(await call("/api/demo"), 200).enabled) {
  const sandbox = expectStatus(await call("/api/demo/session", { method: "POST" }), 201);
  const visit = (path, options) => call(path, { ...options, token: sandbox.token });
  assert.equal(sandbox.role, "demo");
  assert.equal(expectStatus(await visit("/api/v1/reconciliation/ledger-integrity"), 200).issueCount, 0);
  expectStatus(await visit(`${intents}/${id}`), 404);
  expectStatus(await visit("/metrics"), 403);
  expectStatus(await visit("/api/webhooks/endpoints", { method: "POST", body: { url: "https://example.com/hook" } }), 403);
  let delivered = 0;
  for (let attempt = 0; attempt < 40 && !delivered; attempt += 1) {
    delivered = expectStatus(await visit("/api/webhooks/deliveries?status=delivered"), 200).total;
    if (!delivered) await new Promise(resolve => setTimeout(resolve, 500));
  }
  assert(delivered > 0, "The worker did not deliver a sandbox webhook.");
  console.log("Demo sandbox isolation and signed worker delivery passed.");
}

expectStatus(await call("/api/auth/session", { method: "DELETE", token }), 204);
expectStatus(await get("/api/auth/session"), 401);
console.log("API smoke passed for authentication, simulated lifecycle, concurrency, recovery, ledger, reconciliation, credentials and observability.");
