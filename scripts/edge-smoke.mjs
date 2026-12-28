// Runs inside the API container and checks the public surface through Caddy over HTTPS.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const domain = process.env.EDGE_DOMAIN;
const origin = process.env.CORS_ORIGIN;
assert(domain && origin, "Set EDGE_DOMAIN and CORS_ORIGIN.");

const call = (path, { method = "GET", headers = {}, body, secure = true, host = "proxy", port } = {}) => new Promise((resolve, reject) => {
  const request = (secure ? httpsRequest : httpRequest)({
    host, port: port ?? (secure ? 443 : 80), path, method, timeout: 10_000,
    // The smoke domain is served by Caddy's own test authority, not a public certificate.
    ...(secure ? { servername: domain, rejectUnauthorized: false } : {}),
    headers: { Host: domain, ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}), ...headers },
  }, response => {
    response.resume();
    response.on("end", () => resolve({ status: response.statusCode, headers: response.headers }));
  });
  request.once("timeout", () => request.destroy(new Error("Timed out: " + path)));
  request.once("error", reject);
  request.end(body);
});

let ready;
for (let attempt = 0; attempt < 40 && ready?.status !== 200; attempt += 1) {
  ready = await call("/ready").catch(() => undefined);
  if (ready?.status !== 200) await new Promise(resolve => setTimeout(resolve, 500));
}
assert.equal(ready?.status, 200, "HTTPS did not become ready.");
assert.match(ready.headers["strict-transport-security"], /max-age=31536000/);
assert.equal(ready.headers.server, undefined);

const redirect = await call("/ready", { secure: false });
assert.equal(redirect.status, 308);
assert.equal(redirect.headers.location, `https://${domain}/ready`);

const preflight = value => call("/api/auth/login", { method: "OPTIONS", headers: { Origin: value, "Access-Control-Request-Method": "POST" } });
const allowed = await preflight(origin);
assert.equal(allowed.status, 204);
assert.equal(allowed.headers["access-control-allow-origin"], origin);
for (const other of ["https://evil.example", origin + ".evil.example", origin.replace("https:", "http:"), "null"]) {
  const refused = await preflight(other);
  assert.equal(refused.status, 403, other);
  assert.equal(refused.headers["access-control-allow-origin"], undefined, other);
}

const receiver = { method: "POST", body: "{}" };
assert.equal((await call("/demo-receiver/x", receiver)).status, 404);
assert.equal((await call("/demo-receiver/x", { ...receiver, secure: false, host: "127.0.0.1", port: 3000 })).status, 400, "The receiver should exist on the private network.");
assert.equal((await call("/metrics")).status, 401);
assert.equal((await call("/api/auth/login", { method: "POST", body: JSON.stringify({ username: "a".repeat(2 * 1024 * 1024) }) })).status, 413);

// A forged client address must not reset the sign-in limit.
const attempts = [];
for (let index = 0; index < 22 && attempts.at(-1) !== 429; index += 1) {
  attempts.push((await call("/api/auth/login", {
    method: "POST", headers: { "X-Forwarded-For": `203.0.113.${index + 1}` }, body: JSON.stringify({ username: "nobody", password: "incorrect password" }),
  })).status);
}
assert.equal(attempts.at(-1), 429, "Forged addresses avoided the sign-in limit.");
console.log("Edge smoke passed: HTTPS, redirect, HSTS, CORS allowlist, private receiver, body limit and sign-in limit.");
