// Runs .railway/railway.ts on this computer: the same images, commands, variables and limits, behind a proxy
// that treats headers as Railway documents. It contacts no hosting account and removes everything afterwards.
// Needs Docker, Node 22.18 or later and "npm ci --prefix .railway".
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRailwayContext, project } from "../.railway/node_modules/railway/dist/iac/index.js";
import railway from "../.railway/railway.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const id = `aetherpay-rehearsal-${randomBytes(4).toString("hex")}`;
const image = `${id}:local`;
const work = mkdtempSync(join(tmpdir(), `${id}-`));
const [apiHost, appHost] = ["api.example.test", "app.example.test"];
const passed = message => console.log(`PASS  ${message}`);

function run(command, args, { input, check = true, env, shell = false, cwd = root } = {}) {
  const result = spawnSync(command, args, { cwd, input, shell, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } });
  if (check && (result.error || result.status !== 0)) throw new Error(`${command} ${args.slice(0, 2).join(" ")} failed.\n${(result.stdout ?? "").slice(-2500)}${(result.stderr ?? "").slice(-2500)}`);
  return (result.stdout ?? "").trim();
}
const docker = (args, options) => run("docker", args, options);
const task = (command, args, env) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
  child.once("error", reject).once("exit", code => code === 0 ? resolve(output.trim()) : reject(new Error(`${args[0]} exited ${code}\n${output.slice(-3000)}`)));
});
const name = service => `${id}-${service}`;

// Resolve generated secrets and references as Railway does.
const { resources } = await railway(createRailwayContext({ command: "plan", environment: "production" }), project);
const [api, cache, database] = ["api", "redis", "postgres"].map(wanted => resources.find(item => item.name === wanted));
assert.equal(resources.length, 3, "The Free plan allows three services.");
assert.equal(resources.filter(item => item.type === "database" || item.type === "volume" || item.volumeMounts).length, 1, "The Free plan allows one volume.");
const generate = text => {
  const [, length, alphabet] = /^\$\{\{secret\((\d+), "(\w+)"\)\}\}$/.exec(text);
  return Array.from({ length: Number(length) }, () => alphabet[randomInt(alphabet.length)]).join("");
};
const password = randomBytes(24).toString("hex");
const scope = {
  postgres: { PGHOST: "postgres.railway.internal", PGPORT: "5432", PGUSER: "postgres", PGPASSWORD: password, PGDATABASE: "railway" },
  redis: { RAILWAY_PRIVATE_DOMAIN: "redis.railway.internal" }, api: {},
};
for (const service of [cache, api]) for (const [key, variable] of Object.entries(service.variables)) {
  scope[service.name][key] = variable.type === "raw" ? generate(variable.value.generator) : variable.value;
}
scope.api.CORS_ORIGIN = `https://${appHost}`;
for (const [key, value] of Object.entries(scope.api)) {
  scope.api[key] = value.replace(/\$\{\{(?:(\w+)\.)?(\w+)\}\}/g, (_match, service, variable) => {
    const found = scope[service ?? "api"][variable];
    assert(found, `${key} refers to an unknown variable, ${service}.${variable}.`);
    return found;
  });
}
const settings = values => Object.entries(values).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
const network = ["--network", id];
const limits = ["--memory", "512m", "--cpus", "1"]; // the Free plan's limits for one service
const sql = text => docker(["exec", name("postgres"), "psql", "-U", "postgres", "-d", "railway", "-Atc", text]);
const release = () => docker(["run", "--rm", ...network, ...settings(scope.api), image, ...api.deploy.preDeployCommand[0].split(" ")]);
const startApi = (label = "api") => docker(["run", "-d", "--name", name(label), ...network, "--network-alias", "api.railway.internal", ...limits,
  "--stop-timeout", String(api.deploy.drainingSeconds), ...settings(scope.api), image]);
// A second container on the proxy's network. It can set any X-Real-IP, as Railway's proxy can.
const visit = (code, from = "visitor") => JSON.parse(docker(["exec", "-i", name(from), "node", "--input-type=module", "-"], { input: `const api="http://api.railway.internal:${scope.api.PORT}";console.log(JSON.stringify(await(async()=>{${code}})()))` }));
async function healthy(label = "api") {
  const probe = `fetch('http://127.0.0.1:${scope.api.PORT}${api.deploy.healthcheckPath}').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`;
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (spawnSync("docker", ["exec", name(label), "node", "-e", probe]).status === 0) return;
    await delay(200);
  }
  throw new Error("The health check did not pass.");
}

try {
  docker(["network", "create", "--subnet", "100.64.77.0/24", id]); // inside the range that the configuration trusts
  await Promise.all([
    task("docker", ["build", "--quiet", "-f", api.build.dockerfilePath, "-t", image, "."]),
    task(process.execPath, [join(root, "node_modules/vite/bin/vite.js"), "build", "apps/frontend-vault", "--mode", "vercel", "--outDir", join(work, "site"), "--emptyOutDir", "--config", "apps/frontend-vault/vite.config.ts"], { VITE_API_BASE_URL: `https://${apiHost}` }),
    task("docker", ["pull", "--quiet", database.image]),
  ]);
  passed("Backend image and Vercel-mode frontend built");

  docker(["run", "-d", "--name", name("postgres"), ...network, "--network-alias", scope.postgres.PGHOST, ...limits, ...settings({
    POSTGRES_USER: "postgres", POSTGRES_PASSWORD: password, POSTGRES_DB: "railway", PGDATA: "/var/lib/postgresql/data/pgdata", RAILWAY_PRIVATE_DOMAIN: scope.postgres.PGHOST,
  }), "-v", "/var/lib/postgresql/data", database.image]);
  const [, command] = /^\/bin\/sh -c "(.*)"$/.exec(cache.deploy.startCommand);
  docker(["run", "-d", "--name", name("redis"), ...network, "--network-alias", scope.redis.RAILWAY_PRIVATE_DOMAIN, ...limits, "-e", `REDIS_PASSWORD=${scope.redis.REDIS_PASSWORD}`, "--entrypoint", "/bin/sh", cache.source.image, "-c", command]);
  for (let attempt = 0; attempt < 90; attempt += 1) {
    if (spawnSync("docker", ["exec", name("postgres"), "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "railway"]).status === 0) break;
    await delay(500);
  }
  release();
  release();
  assert.equal(sql("SELECT rolsuper OR rolcreaterole OR rolcreatedb FROM pg_roles WHERE rolname='aether_app'"), "f");
  assert.equal(sql("SHOW max_wal_size"), "64MB");
  passed(`Pre-deploy command ran twice on ${sql("SHOW server_version").split(" ")[0]} (Railway's PostgreSQL image): limited role, migrations, log size`);

  const began = Date.now();
  startApi();
  await healthy();
  passed(`Combined API and worker passed the ${api.deploy.healthcheckPath} check after ${((Date.now() - began) / 1000).toFixed(1)} s`);

  const { headers: [{ headers }] } = JSON.parse(readFileSync(join(root, "apps/frontend-vault/vercel.json"), "utf8"));
  writeFileSync(join(work, "Caddyfile"), `{\n admin off\n local_certs\n skip_install_trust\n}
https://${apiHost} {\n reverse_proxy api.railway.internal:${scope.api.PORT} {\n  header_up X-Real-IP {remote_host}\n }\n}
https://${appHost} {\n root * /site\n header {\n${headers.map(({ key, value }) => `  ${key} "${value}"`).join("\n")}\n }\n try_files {path} /index.html\n file_server\n}\n`);
  docker(["run", "-d", "--name", name("edge"), ...network, "--network-alias", apiHost, "--network-alias", appHost, "-p", "127.0.0.1::443",
    "-v", `${join(work, "Caddyfile")}:/etc/caddy/Caddyfile:ro`, "-v", `${join(work, "site")}:/site:ro`, "caddy:2"]);
  for (const label of ["visitor", "visitor2"]) docker(["run", "-d", "--name", name(label), ...network, "--entrypoint", "node", image, "-e", "setInterval(()=>{},1e9)"]);

  await delay(1500);
  const port = docker(["port", name("edge"), "443/tcp"]).split("\n")[0].split(":").at(-1);
  const [smoke, browser] = await Promise.all([
    task("docker", ["exec", "-e", "NODE_TLS_REJECT_UNAUTHORIZED=0", "-e", "NODE_NO_WARNINGS=1", "-e", `API_URL=https://${apiHost}`, "-e", `FRONTEND_URL=https://${appHost}`,
      name("visitor"), "node", "--input-type=module", "-e", readFileSync(join(root, "scripts/hosted-smoke.mjs"), "utf8")]),
    task(process.execPath, ["scripts/demo-smoke.cjs"], {
      FRONTEND_URL: `https://${appHost}`, ALLOW_TEST_CERTIFICATE: "true", HOST_RESOLVER_RULES: `MAP ${appHost}:443 127.0.0.1:${port}, MAP ${apiHost}:443 127.0.0.1:${port}`,
    }),
  ]);
  console.log(`${smoke}\n${browser}`);
  passed("Browser completed the demo across two origins under the Vercel security headers");

  // Two real visitors, both behind the one proxy.
  const left = from => docker(["exec", "-e", "NODE_TLS_REJECT_UNAUTHORIZED=0", "-e", "NODE_NO_WARNINGS=1", name(from), "node", "-e", `fetch('https://${apiHost}/api/demo').then(r=>console.log(r.headers.get('ratelimit-remaining')))`]);
  const [first, other] = [Number(left("visitor")), Number(left("visitor2"))];
  assert(other >= first && other >= 238, `Visitors shared a limit: ${first}, ${other}`);
  passed(`Visitors behind the same proxy have separate limits (${first} and ${other} left)`);

  const closed = visit(`return fetch(api.replace(":${scope.api.PORT}",":3002")+"/demo-receiver/x",{method:"POST"}).then(r=>r.status,e=>e.cause?.code)`);
  assert.equal(closed, "ECONNREFUSED");
  passed("The receiver's own port refuses connections from other containers");

  // A deployment can briefly overlap the previous one. Leases must prevent a second delivery.
  startApi("api2");
  await healthy("api2");
  const opened = visit(`let out=[];for(let i=1;i<=3;i++){out.push((await fetch(api+"/api/demo/session",{method:"POST",headers:{"X-Real-IP":"203.0.113."+i}})).status)}return out`);
  assert.deepEqual(opened, [201, 201, 201]);
  for (let attempt = 0; attempt < 30 && sql("SELECT COUNT(*) FROM payment_events WHERE published_at IS NULL") !== "0"; attempt += 1) await delay(500);
  await delay(4000);
  assert.equal(sql(`SELECT COUNT(*) FROM (SELECT d.id FROM webhook_deliveries d JOIN webhook_endpoints w ON w.id=d.endpoint_id JOIN webhook_delivery_attempts a ON a.delivery_id=d.id
    WHERE w.merchant_id IN (SELECT merchant_id FROM demo_sandboxes ORDER BY created_at DESC LIMIT 3) AND a.outcome='DELIVERED' GROUP BY d.id HAVING COUNT(*)>1) x`), "0");
  const stopped = Date.now();
  docker(["stop", name("api")]);
  assert.equal(docker(["inspect", "--format", "{{.State.ExitCode}} {{.State.OOMKilled}}", name("api")]), "0 false");
  const stopSeconds = ((Date.now() - stopped) / 1000).toFixed(1);
  // The other worker may be sending. A delivery abandoned by the stopped one would stay for its 30-second lease.
  for (let attempt = 0; attempt < 30 && sql("SELECT COUNT(*) FROM webhook_deliveries WHERE status='sending'") !== "0"; attempt += 1) await delay(500);
  assert.equal(sql("SELECT COUNT(*) FROM webhook_deliveries WHERE status='sending'"), "0", "The stopped worker abandoned a delivery.");
  assert.equal(sql("SELECT COUNT(*) FROM webhook_delivery_attempts WHERE outcome='LEASE_EXPIRED'"), "0");
  passed(`Two overlapping workers delivered nothing twice; the old one stopped cleanly in ${stopSeconds} s and abandoned nothing`);

  // The restarted process still knows the count.
  const statuses = visit(`const all=await Promise.all(Array.from({length:20},(_,i)=>fetch(api+"/api/demo/session",{method:"POST",headers:{"X-Real-IP":"192.0.2."+(i+1)}}).then(r=>r.status)));return all`);
  assert.equal(sql("SELECT COUNT(*) FROM demo_sandboxes"), "15");
  assert(statuses.includes(429) && statuses.every(status => status === 201 || status === 429));
  docker(["restart", name("api2"), name("redis")]);
  await healthy("api2");
  assert.equal(visit(`return (await(await fetch(api+"/api/demo/session",{method:"POST",headers:{"X-Real-IP":"192.0.2.99"}})).json()).code`), "demo_capacity_reached");
  passed("20 simultaneous visitors could not pass 15 sandboxes, nor after restarting the API and Redis");

  docker(["stop", name("redis")]);
  await delay(2500);
  assert.deepEqual(visit(`return Promise.all(["/live","/ready","/api/demo"].map(async p=>(await fetch(api+p)).status))`), [200, 503, 503]);
  docker(["start", name("redis")]);
  let recovered;
  for (let attempt = 0; attempt < 30 && recovered !== 200; attempt += 1) { await delay(500); recovered = visit(`return (await fetch(api+"/ready")).status`); }
  assert.equal(recovered, 200);
  assert.equal(docker(["inspect", "--format", "{{.State.Running}}", name("api2")]), "true");
  passed("Redis outage: process stays live, reports not ready, refuses requests, then recovers without a restart");

  sql("UPDATE demo_sandboxes SET created_at=created_at-INTERVAL '9 days', expires_at=expires_at-INTERVAL '9 days' WHERE merchant_id=(SELECT MIN(merchant_id) FROM demo_sandboxes)");
  const cleanup = (...args) => docker(["exec", name("api2"), "node", "apps/backend-core/dist/tools/cleanupDemo.js", ...args]);
  assert.match(cleanup(), /Nothing was deleted\. 1 expired/);
  assert.match(cleanup("--confirm"), /"sandboxes":1/);
  assert.equal(sql("SELECT COUNT(*) FROM demo_sandboxes"), "14");
  passed("Cleanup previewed, then removed one expired sandbox");

  const logs = ["api", "api2"].map(label => { const result = spawnSync("docker", ["logs", name(label)], { encoding: "utf8" }); return result.stdout + result.stderr; }).join("");
  for (const value of [password, scope.redis.REDIS_PASSWORD, scope.api.APP_DATABASE_PASSWORD, scope.api.WEBHOOK_ENCRYPTION_KEY, "whsec_"]) assert(!logs.includes(value), "A secret was logged.");
  passed("No generated secret appears in the application logs");
  await delay(3000);
  console.log(`INFO  database ${sql("SELECT pg_size_pretty(pg_database_size('railway'))")}, volume ${docker(["exec", name("postgres"), "du", "-sm", "/var/lib/postgresql/data"]).split("\t")[0]} MB`);
  console.log("INFO  " + docker(["stats", "--no-stream", "--format", "{{.Name}} {{.MemUsage}} {{.CPUPerc}}", name("api2"), name("postgres"), name("redis")]).replaceAll(id + "-", "").replaceAll("\n", "; "));
  console.log("Railway rehearsal passed.");
} catch (error) {
  console.error(error.message);
  for (const label of ["api", "api2", "postgres", "edge"]) {
    const result = spawnSync("docker", ["logs", "--tail", "25", name(label)], { encoding: "utf8" });
    if (result.status === 0) console.error(`--- ${label} ---\n${result.stdout}${result.stderr}`);
  }
  process.exitCode = 1;
} finally {
  const containers = docker(["ps", "-aq", "--filter", `name=^${id}-`], { check: false }).split("\n").filter(Boolean);
  if (containers.length) docker(["rm", "-fv", ...containers], { check: false });
  docker(["network", "rm", id], { check: false });
  docker(["image", "rm", image], { check: false });
  rmSync(work, { recursive: true, force: true });
}
