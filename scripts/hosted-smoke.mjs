// Checks a hosted deployment through its public addresses only, exactly as a visitor would.
// Usage: API_URL=https://... FRONTEND_URL=https://... node scripts/hosted-smoke.mjs
// It opens one demo sandbox, so it uses one of the day's places.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const origin = name => {
  const url = new URL(process.env[name] ?? "");
  assert.equal(url.protocol, "https:", `${name} must use HTTPS.`);
  return url.origin;
};
const [api, frontend] = [origin("API_URL"), origin("FRONTEND_URL")];
const send = (url, { headers, ...options } = {}) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(30_000), headers: { ...headers }, ...options });
const json = async (path, { body, token, ...options } = {}) => {
  const response = await send(api + path, {
    ...options, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    headers: { ...(body ? { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers },
  });
  return { status: response.status, headers: response.headers, data: await response.json().catch(() => undefined) };
};
const passed = message => console.log(`PASS  ${message}`);

for (const path of ["/live", "/ready", "/health"]) assert.equal((await json(path)).status, 200, path);
passed("API is live, and reaches PostgreSQL and Redis");

for (const path of ["/metrics", "/api/ledger", "/api/payment-intents", "/api/credentials"]) assert.equal((await json(path)).status, 401, path);
const event = { id: "evt_x", event: "payment.captured", data: {} };
assert.equal((await json("/demo-receiver/whe_x", { body: event, headers: { "X-Aether-Event-Id": "evt_x", "X-Aether-Signature": `t=${Date.now()},v1=${"0".repeat(64)}` } })).status, 404);
passed("Private data needs a sign-in, and the webhook receiver is not public");

const preflight = value => send(api + "/api/auth/login", { method: "OPTIONS", headers: { Origin: value, "Access-Control-Request-Method": "POST" } });
assert.equal((await preflight(frontend)).headers.get("access-control-allow-origin"), frontend, "CORS_ORIGIN does not match the frontend.");
for (const other of ["https://evil.example", `${frontend}.evil.example`]) {
  const refused = await preflight(other);
  assert.deepEqual([refused.status, refused.headers.get("access-control-allow-origin")], [403, null], other);
}
passed("Only this frontend may call the API from a browser");

// Every request must land in one counter, whatever address it claims.
const remaining = async forged => Number((await json("/api/demo", { headers: { "X-Real-IP": forged, "X-Forwarded-For": forged, Forwarded: `for=${forged}` } })).headers.get("ratelimit-remaining"));
const counts = [];
for (let index = 1; index <= 5; index += 1) counts.push(await remaining(`198.51.100.${index}`));
if (counts[4] > counts[0]) { counts.length = 0; for (let index = 1; index <= 5; index += 1) counts.push(await remaining(`198.51.100.${index}`)); } // a new minute began
assert(counts.every((value, index) => index === 0 || value < counts[index - 1]), `Forged addresses changed the limit: ${counts}`);
passed(`Forged client addresses do not reset the limit (${counts.join(", ")} left)`);

const flood = await Promise.all(Array.from({ length: 60 }, () => send(api + "/ready").then(response => response.status)));
assert(flood.every(status => status === 200), "Health checks failed under a burst.");
passed("60 simultaneous health checks all answered 200");

const opened = await json("/api/demo/session", { method: "POST" });
assert.equal(opened.status, 201, opened.data?.code);
const token = opened.data.token;
const intent = await json("/api/v1/payment-intents", { token, body: { amount: "4200", currency: "USD" } });
assert.equal(intent.status, 201);
const authorized = await json(`/api/v1/payments/${intent.data.id}/confirm`, { token, body: { token: "tok_visa_valid" } });
assert.equal(authorized.data.status, "AUTHORIZED");
const captured = await json(`/api/v1/payment-intents/${intent.data.id}/capture`, { token, body: {} });
assert.equal(captured.data.status, "CAPTURED");
assert.equal((await json("/api/v1/reconciliation/ledger-integrity", { token })).data.status, "healthy");
passed("Demo sandbox opened; a simulated payment was authorized, captured and balanced in the ledger");

const before = (await json("/api/webhooks/deliveries?status=delivered", { token })).data.total;
let delivered = before;
for (let attempt = 0; attempt < 30 && !(delivered > 6); attempt += 1) {
  await delay(1000);
  delivered = (await json("/api/webhooks/deliveries?status=delivered", { token })).data.total;
}
assert(delivered > 6, "The worker did not deliver the webhooks.");
assert.equal((await json("/api/health/details", { token })).data.worker.status, "ok");
passed(`Worker is running and delivered ${delivered} signed webhooks`);

const page = await send(frontend + "/");
const html = await page.text();
assert.equal(page.status, 200);
assert.match(html, /<div id="root">/);
assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
assert.equal(page.headers.get("x-frame-options"), "DENY");
assert.equal((await send(frontend + "/payments")).status, 200, "Opening a page address directly failed.");
let bundle = "";
for (const [, path] of html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)) bundle += await (await send(frontend + path)).text();
assert(bundle.includes(api), "The frontend was built for a different API.");
assert.doesNotMatch(bundle, /https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)|postgres(?:ql)?:\/\/|rediss?:\/\/|WEBHOOK_ENCRYPTION_KEY|DATABASE_URL|whsec_[\w-]{20}/);
passed("Frontend loads with its security headers, uses this API, and contains no local address or credential");
console.log("Hosted smoke passed.");
