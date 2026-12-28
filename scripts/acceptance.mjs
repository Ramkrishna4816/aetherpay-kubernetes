// Runs the built API, worker and frontend against real PostgreSQL and Redis, then every live smoke suite.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const requireBackend = createRequire(join(root, "apps/backend-core/package.json"));
const requireFrontend = createRequire(join(root, "apps/frontend-vault/package.json"));
const pg = requireBackend("pg");
const Redis = requireBackend("ioredis");

assert(process.env.TEST_DATABASE_URL, "Set TEST_DATABASE_URL to a local PostgreSQL account that can create databases.");
const databaseUrl = new URL(process.env.TEST_DATABASE_URL);
const redisUrl = new URL(process.env.REDIS_URL ?? "redis://127.0.0.1:6379");
for (const url of [databaseUrl, redisUrl]) {
  assert(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "Acceptance only runs against local services.");
}
const name = "aetherpay_accept_" + randomBytes(7).toString("hex");
const admin = new pg.Pool({ connectionString: databaseUrl.href, connectionTimeoutMillis: 3000 });
const services = [];
const secret = () => randomBytes(24).toString("hex");
const env = { ...process.env };
let created = false;
let site;
let dist;

async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function emptyRedisDatabase() {
  const redis = new Redis(redisUrl.href, { maxRetriesPerRequest: 0, retryStrategy: () => null });
  try {
    for (let slot = 15; slot > 0; slot -= 1) {
      await redis.select(slot);
      if (await redis.dbsize() === 0) return slot;
    }
  } finally {
    redis.disconnect();
  }
  throw new Error("No empty Redis database is available.");
}

function start(args, values = {}, cwd = root) {
  const child = spawn(process.execPath, args, { cwd, env: { ...env, ...values }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const service = { child, output: "", closed: new Promise(resolve => { child.once("close", resolve); child.once("error", () => resolve(-1)); }) };
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { service.output += chunk; });
  return service;
}
async function run(label, args, values, cwd) {
  const began = Date.now();
  const task = start(args, values, cwd);
  const code = await task.closed;
  console.log(`[${code === 0 ? "PASS" : "FAIL"}] ${label} (${((Date.now() - began) / 1000).toFixed(1)}s)`);
  if (code !== 0) throw new Error(`${label} exited ${code}.\n${task.output}`);
  return task.output;
}
async function ready(url, label) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await fetch(url, { signal: AbortSignal.timeout(1000) }).then(response => response.ok, () => false)) return;
    await delay(200);
  }
  throw new Error(label + " did not become ready.");
}

/** Serve the bundle with the deployed security headers so a policy violation fails the browser tests. */
async function serveFrontend(port, apiOrigin) {
  const { headers: [{ headers }] } = JSON.parse(await readFile(join(root, "apps/frontend-vault/vercel.json"), "utf8"));
  const types = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
  const sent = Object.fromEntries(headers.map(({ key, value }) => [key, value.replace("connect-src https:", "connect-src " + apiOrigin)]));
  assert(sent["Content-Security-Policy"].includes(apiOrigin), "The deployed connect-src rule was not found.");
  const server = createHttpServer(async (req, res) => {
    const path = normalize(new URL(req.url, "http://localhost").pathname);
    const asset = types[extname(path)];
    try {
      const body = await readFile(join(dist, asset ? path : "index.html"));
      res.writeHead(200, { ...sent, "Content-Type": asset ?? "text/html" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  }).listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}

try {
  const [apiPort, workerPort, uiPort] = [await freePort(), await freePort(), await freePort()];
  redisUrl.pathname = "/" + await emptyRedisDatabase();
  dist = await mkdtemp(join(tmpdir(), "aetherpay-dist-"));
  await admin.query("CREATE DATABASE " + name);
  created = true;
  databaseUrl.pathname = "/" + name;
  const apiOrigin = "http://127.0.0.1:" + apiPort;
  Object.assign(env, {
    NODE_ENV: "development", HOST: "127.0.0.1", DATABASE_URL: databaseUrl.href, REDIS_URL: redisUrl.href,
    API_BASE_URL: apiOrigin, VITE_API_BASE_URL: apiOrigin, FRONTEND_URL: "http://127.0.0.1:" + uiPort, CORS_ORIGIN: "http://127.0.0.1:" + uiPort,
    WEBHOOK_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
    DEMO_MODE: "true", DEMO_RECEIVER_ORIGIN: apiOrigin, ENABLE_CHAOS_ADMIN: "true",
    // The suites share one address and run together. The limiter itself has its own tests.
    API_WRITE_RATE_LIMIT: "600",
    SMOKE_USERNAME: "test_ops_admin", SMOKE_PASSWORD: secret(), SMOKE_OTHER_USERNAME: "test_other_admin", SMOKE_OTHER_PASSWORD: secret(),
  });
  const backend = "apps/backend-core/dist/";
  const vite = join(dirname(requireFrontend.resolve("vite/package.json")), "bin/vite.js");
  await Promise.all([
    run("frontend build", [vite, "build", "--outDir", dist, "--emptyOutDir"], {}, join(root, "apps/frontend-vault")),
    run("migrations", [backend + "infra/initDb.js"]),
  ]);
  const provision = [backend + "tools/provisionDashboard.js"];
  await Promise.all([
    run("provision administrator", [...provision, env.SMOKE_USERNAME, "demo", "system_admin"], { DASHBOARD_PASSWORD: env.SMOKE_PASSWORD }),
    run("provision second merchant", [...provision, env.SMOKE_OTHER_USERNAME, "other", "merchant_admin"], { DASHBOARD_PASSWORD: env.SMOKE_OTHER_PASSWORD }),
  ]);
  services.push(["api", start([backend + "main.js"], { APP_ROLE: "api", PORT: String(apiPort) })]);
  services.push(["worker", start([backend + "main.js"], { APP_ROLE: "worker", PORT: String(workerPort) })]);
  site = await serveFrontend(uiPort, apiOrigin);
  await Promise.all([ready(apiOrigin + "/ready", "API"), ready(`http://127.0.0.1:${workerPort}/ready`, "Worker")]);

  const results = await Promise.allSettled([
    run("API smoke", ["scripts/api-smoke.mjs"]),
    run("browser smoke", ["scripts/browser-smoke.cjs"]),
    run("demo browser smoke", ["scripts/demo-smoke.cjs"]),
  ]);
  const failures = results.filter(result => result.status === "rejected").map(result => result.reason.message);
  if (failures.length) throw new Error(failures.join("\n\n"));
  console.log("Acceptance passed.");
} catch (error) {
  console.error(error.message);
  for (const [label, service] of services) console.error(`--- ${label} log ---\n${service.output.slice(-4000)}`);
  process.exitCode = 1;
} finally {
  site?.closeAllConnections();
  site?.close();
  for (const [, { child }] of services) if (child.exitCode === null) child.kill();
  await Promise.all(services.map(([, { closed }]) => closed));
  if (created) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
  await admin.end();
  if (dist) await rm(dist, { recursive: true, force: true });
}
