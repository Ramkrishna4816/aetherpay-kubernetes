import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const project = `aetherpay-smoke-${randomBytes(8).toString("hex")}`;
const image = `${project}:local`;
const secret = () => randomBytes(32).toString("hex");
const env = {
  ...process.env,
  COMPOSE_DISABLE_ENV_FILE: "1",
  AETHERPAY_BACKEND_IMAGE: image,
  AETHERPAY_DB_NAME: "aetherpay",
  AETHERPAY_DB_OWNER_PASSWORD: secret(),
  AETHERPAY_DB_PASSWORD: secret(),
  AETHERPAY_REDIS_PASSWORD: secret(),
  WEBHOOK_ENCRYPTION_KEY: secret(),
  CORS_ORIGIN: "https://app.example.test",
  API_DOMAIN: "api.localhost",
  ACME_EMAIL: "ops@example.test",
  ENABLE_CHAOS_ADMIN: "false",
  PG_POOL_MAX: "12",
  DEMO_MODE: "true",
  AETHERPAY_BACKUP_DIR: "backup_data",
  SMOKE_USERNAME: "smoke_admin",
  SMOKE_PASSWORD: secret(),
  SMOKE_OTHER_USERNAME: "smoke_other",
  SMOKE_OTHER_PASSWORD: secret(),
};

function docker(args, { capture = false, input, extraEnv, check = true } = {}) {
  const result = spawnSync("docker", args, {
    cwd: root,
    env: { ...env, ...extraEnv },
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: [input === undefined ? "inherit" : "pipe", capture ? "pipe" : "inherit", "inherit"],
  });
  if (check && (result.error || result.status !== 0)) {
    throw new Error(`Docker command failed (${args.slice(0, 2).join(" ")}).`, { cause: result.error });
  }
  return capture ? result.stdout?.trim() : result.status;
}

const compose = (args, options) => docker(["compose", "--project-name", project, "--file", "docker-compose.prod.yml", ...args], options);
const postgres = (args, options) => compose(["exec", "-T", "postgres", ...args], options);

function verifyRestore() {
  const archive = "/tmp/aetherpay-smoke.dump";
  const psql = ["psql", "--no-psqlrc", "--no-align", "--tuples-only", "--set=ON_ERROR_STOP=1"];
  const checks = `
    SELECT COUNT(*) FROM schema_migrations;
    SELECT currency, COUNT(*) FROM payment_intents GROUP BY currency ORDER BY currency;
    SELECT j.id, p.currency, l.id, l.account_id, l.direction, l.amount
    FROM journal_transactions j JOIN payment_intents p ON p.id = j.intent_id
    JOIN posting_lines l ON l.transaction_id = j.id ORDER BY j.id, l.id;
    SELECT status, COUNT(*) FROM payment_operations GROUP BY status ORDER BY status;
    SELECT id, event_type, published_at FROM payment_events ORDER BY id;
    SELECT COUNT(*) FROM reconciliation_runs;
    SELECT id, run_id, intent_id, reason, delta_gross FROM reconciliation_discrepancies ORDER BY id;
  `;
  const original = postgres([...psql, "-U", "aether_owner", "-d", "aetherpay"], { capture: true, input: checks });
  // Restore the file that the scheduled backup service itself writes.
  compose(["run", "--rm", "--no-deps", "-T", "backup", "once"]);
  const volume = `${project}_backup_data`;
  const file = docker(["run", "--rm", "-v", `${volume}:/backups:ro`, "postgres:17", "sh", "-ec", "ls -1t /backups/*.dump | head -n 1"], { capture: true });
  const dump = docker(["run", "--rm", "-v", `${volume}:/backups:ro`, "postgres:17", "base64", "-w0", file], { capture: true });
  postgres(["sh", "-ec", `base64 -d > ${archive}`], { input: dump });
  postgres(["createdb", "-U", "aether_owner", "aetherpay_restore"]);
  postgres(["pg_restore", "--exit-on-error", "--single-transaction", "-U", "aether_owner", "-d", "aetherpay_restore", archive]);
  const restored = postgres([
    "sh", "-ec", 'export PGPASSWORD="$AETHERPAY_DB_PASSWORD"; exec "$@"', "restore-check",
    ...psql, "-h", "127.0.0.1", "-U", "aether_app", "-d", "aetherpay_restore",
  ], { capture: true, input: checks });
  assert(original, "Expected the source PostgreSQL checks to return rows.");
  assert.equal(restored, original, "Restored database rows or application grants differ from the source.");
  console.log("PostgreSQL backup restored. The application role read the expected migrations, postings, and operational records.");
}

function provision(username, password, merchant, role) {
  compose(["exec", "-T", "-e", "DASHBOARD_PASSWORD", "api", "node", "apps/backend-core/dist/tools/provisionDashboard.js", username, merchant, role],
    { extraEnv: { DASHBOARD_PASSWORD: password } });
}

try {
  const socket = /^(?:npipe|unix):\/\//i;
  const endpoint = docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { capture: true });
  if (!socket.test(endpoint ?? "") || (env.DOCKER_HOST && !socket.test(env.DOCKER_HOST))) {
    throw new Error("The Compose smoke test requires a local Docker socket.");
  }
  if (docker(["info", "--format", "{{.OSType}}"], { capture: true }) !== "linux") {
    throw new Error("Switch Docker to Linux containers before running the Compose smoke test.");
  }

  const config = JSON.parse(compose(["config", "--format", "json"], { capture: true }));
  assert.equal(config.name, project);
  assert.equal(config.networks.data.internal, true);
  const published = Object.entries(config.services).filter(([, service]) => service.ports?.length);
  assert.deepEqual(published.map(([name]) => name), ["proxy"]);
  for (const [name, service] of Object.entries(config.services)) {
    assert(service.mem_limit && service.logging?.options?.["max-size"], `${name} needs memory and log limits.`);
    assert(service.security_opt?.includes("no-new-privileges:true"), `${name} must not gain privileges.`);
  }
  for (const name of ["postgres", "redis"]) assert.deepEqual(Object.keys(config.services[name].networks), ["data"]);
  for (const service of ["api", "worker", "migrate"]) assert.equal(config.services[service].image, image);
  console.log(`Starting disposable test project ${project}.`);
  try {
    compose(["build", "migrate"]);
    compose(["up", "--wait", "--wait-timeout", "180", "api", "worker"]);
    provision(env.SMOKE_USERNAME, env.SMOKE_PASSWORD, "demo", "system_admin");
    provision(env.SMOKE_OTHER_USERNAME, env.SMOKE_OTHER_PASSWORD, "other", "merchant_admin");
    compose([
      "exec", "-T", "-e", "SMOKE_USERNAME", "-e", "SMOKE_PASSWORD", "-e", "SMOKE_OTHER_USERNAME", "-e", "SMOKE_OTHER_PASSWORD",
      "api", "node", "--input-type=module", "-",
    ], { input: readFileSync(new URL("./api-smoke.mjs", import.meta.url), "utf8") });
    // "run" does not publish ports, so this never binds 80 or 443 on the host.
    const edge = `${project}-edge`;
    try {
      compose(["run", "--detach", "--no-deps", "--use-aliases", "--name", edge, "proxy"]);
      compose(["exec", "-T", "-e", `EDGE_DOMAIN=${env.API_DOMAIN}`, "api", "node", "--input-type=module", "-"],
        { input: readFileSync(new URL("./edge-smoke.mjs", import.meta.url), "utf8") });
    } catch (error) {
      docker(["logs", edge], { check: false });
      throw error;
    } finally {
      docker(["rm", "--force", "--volumes", edge], { check: false });
    }
    compose(["stop", "api", "worker"]);
    verifyRestore();
    // The documented recovery and rollback path: switch the database and the image tag, then start without building.
    const previous = `${project}:previous`;
    docker(["tag", image, previous]);
    const recovery = { AETHERPAY_DB_NAME: "aetherpay_restore", AETHERPAY_BACKEND_IMAGE: previous };
    compose(["up", "--no-build", "--wait", "--wait-timeout", "120", "api", "worker"], { extraEnv: recovery });
    assert.equal(docker(["inspect", "--format", "{{.Config.Image}}", compose(["ps", "--quiet", "api"], { capture: true })], { capture: true }), previous);
    compose(["exec", "-T", "-e", "SMOKE_USERNAME", "-e", "SMOKE_PASSWORD", "api", "node", "--input-type=module", "-"],
      { input: readFileSync(new URL("./recovery-smoke.mjs", import.meta.url), "utf8") });
    compose(["run", "--rm", "--no-deps", "-T", "--entrypoint", "caddy", "proxy", "validate", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]);
    console.log("Production Compose smoke passed for API, worker readiness, tenant isolation, the HTTPS edge, PostgreSQL restore and proxy configuration.");
  } catch (error) {
    compose(["logs", "--no-color"], { check: false });
    throw error;
  } finally {
    if (compose(["down", "--volumes"], { check: false }) !== 0) {
      console.error(`Docker could not remove disposable project ${project}.`);
      process.exitCode = 1;
    }
    for (const tag of [image, `${project}:previous`]) {
      if (docker(["image", "ls", "--quiet", "--filter", `reference=${tag}`], { capture: true, check: false })) {
        if (docker(["image", "rm", tag], { check: false }) !== 0) process.exitCode = 1;
      }
    }
  }
} catch (error) {
  console.error(`Compose smoke stopped. ${error.message}`);
  process.exitCode = 1;
}
