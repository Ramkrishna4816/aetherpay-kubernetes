// Runs in a container beside the test cluster and checks what the public can reach through Traefik.
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const { EDGE_ADDRESS: host, EDGE_DOMAIN: domain, EDGE_CA: ca, EDGE_MODE: mode = "surface" } = process.env;
const call = (path, { method = "GET", headers = {}, body, secure = true } = {}) => new Promise((resolve, reject) => {
  const request = (secure ? httpsRequest : httpRequest)({
    host, port: secure ? 443 : 80, path, method, timeout: 10_000, agent: false,
    ...(secure ? { servername: domain, ca } : {}),
    headers: { Host: domain, ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}), ...headers },
  }, response => {
    let text = "";
    response.setEncoding("utf8").on("data", chunk => { text += chunk; });
    response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, text }));
  });
  request.once("timeout", () => request.destroy(new Error("Timed out: " + path)));
  request.once("error", reject);
  request.end(body);
});
const login = headers => call("/api/auth/login", { method: "POST", headers, body: JSON.stringify({ username: "nobody", password: "incorrect password" }) });

if (mode === "load") {
  // Requests one page and one API route continuously until stopped, then reports every failure.
  let running = true;
  const failures = [];
  let total = 0;
  process.once("SIGTERM", () => { running = false; });
  const loop = async path => {
    while (running) {
      total += 1;
      try {
        const { status } = await call(path);
        if (status !== 200) failures.push(`${path} ${status}`);
      } catch (error) { failures.push(`${path} ${error.message}`); }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  await Promise.all(["/ready", "/ready", "/", "/"].map(loop));
  console.log(JSON.stringify({ total, failures }));
} else if (mode === "another-client") {
  assert.equal((await login()).status, 401, "A second visitor must not inherit the first visitor's sign-in limit.");
  console.log("Client addresses are kept separate through the ingress.");
} else {
  const page = await call("/payments");
  assert.equal(page.status, 200);
  assert.match(page.text, /<div id="root">/);
  assert.match(page.headers["content-security-policy"], /connect-src 'self'/);
  assert.match(page.headers["strict-transport-security"], /max-age=31536000/);
  assert.equal((await call("/ready")).status, 200);
  assert.equal((await call("/api/auth/session")).status, 401);
  assert.equal((await call("/api/auth/login", { method: "POST", headers: { Origin: "https://evil.example" }, body: "{}" })).status, 403);

  const redirect = await call("/payments", { secure: false });
  assert([301, 308].includes(redirect.status));
  assert.equal(redirect.headers.location, `https://${domain}/payments`);

  // These exist on the API but have no public route, so the dashboard answers instead.
  for (const path of ["/metrics", "/health", "/live"]) assert.match((await call(path)).text, /<div id="root">/, path);
  assert.equal((await call("/demo-receiver/x", { method: "POST", body: "{}" })).status, 405);

  const attempts = [];
  for (let index = 0; index < 22 && attempts.at(-1) !== 429; index += 1) attempts.push((await login({ "X-Forwarded-For": `203.0.113.${index + 1}` })).status);
  assert.equal(attempts.at(-1), 429, "Forged addresses avoided the sign-in limit.");
  console.log("Ingress smoke passed: trusted certificate, routing, redirect, HSTS, private endpoints and sign-in limit.");
}
