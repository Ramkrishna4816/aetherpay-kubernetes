// Runs inside the API container after it has been started on a restored database.
import assert from "node:assert/strict";

const call = async (path, { method = "GET", body, token } = {}) => {
  const response = await fetch("http://127.0.0.1:3000" + path, {
    method, signal: AbortSignal.timeout(10_000), ...(body ? { body: JSON.stringify(body) } : {}),
    headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID(), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  const data = await response.json();
  assert(response.ok, `${path} returned ${response.status} ${data.code}`);
  return data;
};
const { token } = await call("/api/auth/login", { method: "POST", body: { username: process.env.SMOKE_USERNAME, password: process.env.SMOKE_PASSWORD } });
const integrity = () => call("/api/v1/reconciliation/ledger-integrity", { token });
const before = await integrity();
assert(before.transactionCount > 0 && before.issueCount === 0, "The restored ledger should contain balanced journals.");
const payment = await call("/api/v1/payment-intents", { method: "POST", token, body: { amount: "500", currency: "USD" } });
await call(`/api/v1/payments/${payment.id}/confirm`, { method: "POST", token, body: { token: "tok_visa_valid" } });
assert.equal((await call(`/api/v1/payment-intents/${payment.id}/capture`, { method: "POST", token, body: {} })).status, "CAPTURED");
const after = await integrity();
assert.equal(after.transactionCount, before.transactionCount + 1);
assert.equal(after.issueCount, 0);
console.log("Recovery smoke passed: the application signed in, verified history and captured a payment on the restored database.");
