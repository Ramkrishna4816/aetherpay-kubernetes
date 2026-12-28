// Installs the chart on a disposable single-node K3s cluster in Docker and exercises it. Needs only Docker and Node.
// KEEP_CLUSTER=true leaves the cluster running. SKIP_BROWSER=true leaves out the Playwright run.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const k3sImage = "rancher/k3s:v1.37.4-k3s1";
const helmImage = "alpine/helm:4.3.3";
const pebbleImage = "ghcr.io/letsencrypt/pebble:latest";
const certManagerVersion = "v1.22.0";
const name = `aetherpay-k3s-${randomBytes(4).toString("hex")}`;
const domain = "pay.example.test";
const releases = ["first", "second"].map(tag => `${name}-${tag}`);
const components = ["api", "worker", "frontend"];
const secret = () => randomBytes(24).toString("hex");
const users = { SMOKE_USERNAME: "smoke_admin", SMOKE_PASSWORD: secret(), SMOKE_OTHER_USERNAME: "smoke_other", SMOKE_OTHER_PASSWORD: secret() };
const file = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const sleep = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000));

function docker(args, { input, check = true, quiet = false } = {}) {
  const result = spawnSync("docker", args, { cwd: root, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  if (check && result.status !== 0) {
    if (!quiet) console.error(result.stdout, result.stderr);
    throw new Error(`docker ${args.slice(0, 2).join(" ")} failed.`, { cause: result.error });
  }
  return check ? result.stdout.trim() : { status: result.status, output: result.stdout + result.stderr };
}
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"], ...options });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve(output) : reject(new Error(`${command} ${args.slice(0, 3).join(" ")} failed.\n${output.slice(-4000)}`)));
  });
}
const kubectl = (args, options) => docker(["exec", "-i", name, "kubectl", ...args], options);
const k = (args, options) => kubectl(["-n", "aetherpay", ...args], options);
const helmArgs = (config, args) => ["run", "--rm", "--network", `container:${name}`, "-v", `${name}-config:/config:ro`, "-v", `${root}deploy/helm:/charts:ro`,
  "-e", `KUBECONFIG=/config/${config}`, helmImage, ...args];
const helm = (args, options) => docker(helmArgs("deployer.yaml", ["-n", "aetherpay", ...args]), options);
const sql = (query, database = "aetherpay") => k(["exec", "aetherpay-postgres-0", "--", "psql", "-U", "aether_owner", "-d", database, "-Atc", query]);
const ledger = database => sql("SELECT (SELECT COUNT(*) FROM payment_intents), (SELECT COUNT(*) FROM journal_transactions), (SELECT COUNT(*) FROM posting_lines), (SELECT COALESCE(SUM(amount), 0) FROM posting_lines)", database);
const rollout = target => k(["rollout", "status", target, "--timeout=150s"]);
const allReady = () => { for (const target of ["statefulset/aetherpay-postgres", "statefulset/aetherpay-redis", ...components.map(item => `deployment/aetherpay-${item}`)]) rollout(target); };
const inApi = (script, env = {}) => k(["exec", "-i", "deployment/aetherpay-api", "-c", "api", "--", "env", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), "node", "--input-type=module", "-"], { input: file(script) });
const connects = (target, host, port) => k(["exec", target, "--", "node", "-e",
  `const s=require("node:net").connect(${port},"${host}",()=>process.exit(0));s.setTimeout(4000,()=>process.exit(3));s.on("error",()=>process.exit(3))`], { check: false }).status === 0;
const imageOf = component => k(["get", "deployment", `aetherpay-${component}`, "-o", "jsonpath={.spec.template.spec.containers[0].image}"]);

const began = Date.now();
async function step(label, work) {
  const started = Date.now();
  try {
    const detail = await work();
    console.log(`[PASS] ${label} (${((Date.now() - started) / 1000).toFixed(1)}s)${detail ? `: ${detail}` : ""}`);
  } catch (error) {
    console.log(`[FAIL] ${label}`);
    throw error;
  }
}

let address; let authority; let publicArgs;
const edge = (mode, extra = []) => ["run", "--rm", "-i", ...extra, "--network", name, "-e", `EDGE_ADDRESS=${address}`, "-e", `EDGE_DOMAIN=${domain}`,
  "-e", `EDGE_CA=${authority}`, "-e", `EDGE_MODE=${mode}`, `aetherpay-api:${releases[0]}`, "node", "--input-type=module"];

/** Sends steady traffic while work runs and fails if any request does. */
async function withoutDowntime(work) {
  const client = `${name}-load`;
  docker(["run", "-d", ...edge("load").slice(3), "-e", file("scripts/k8s-edge-smoke.mjs")].flatMap(part => part === "run" ? ["run", "--name", client] : [part]));
  try {
    await sleep(2);
    await work();
    await sleep(3);
    docker(["stop", "-t", "20", client]);
    const { total, failures } = JSON.parse(docker(["logs", client]));
    assert.deepEqual(failures, [], `${failures.length} of ${total} requests failed.`);
    return `${total} requests, 0 failed`;
  } finally { docker(["rm", "-f", client], { check: false }); }
}
const upgrade = (tag, extra = []) => ["upgrade", "--install", "aetherpay", "/charts/aetherpay", "-f", "/charts/aetherpay/values-prod.yaml",
  "--set", "image.registry=", "--set", `image.tag=${tag}`, "--set", `ingress.host=${domain}`,
  "--set", "ingress.letsEncrypt.server=https://pebble:14000/dir", "--set", `ingress.letsEncrypt.caBundle=${publicArgs}`, "--wait", ...extra];

async function main() {
  await Promise.all([step("build images", async () => {
    const build = component => run("docker", ["build", "-q", "-t", `aetherpay-${component}:${releases[0]}`,
      ...(component === "frontend" ? ["-f", "apps/frontend-vault/Dockerfile"] : ["-f", "apps/backend-core/Dockerfile", "--target", component]), "."]);
    await Promise.all(components.map(build));
    for (const component of components) docker(["tag", `aetherpay-${component}:${releases[0]}`, `aetherpay-${component}:${releases[1]}`]);
    for (const image of ["postgres:17", "redis:7", helmImage, pebbleImage]) if (docker(["image", "inspect", image], { check: false }).status !== 0) await run("docker", ["pull", "-q", image]);
  }), step("start K3s", async () => {
    docker(["network", "create", name]);
    docker(["run", "-d", "--name", name, "--hostname", "k3s", "--network", name, "--privileged", "--tmpfs", "/run", "--tmpfs", "/var/run",
      "-v", `${name}-data:/var/lib/rancher/k3s`, "-v", `${name}-config:/etc/rancher/k3s`, "-p", "127.0.0.1::443", k3sImage, "server", "--secrets-encryption"]);
    for (let attempt = 0; attempt < 90; attempt += 1) {
      if (kubectl(["-n", "kube-system", "get", "service", "traefik"], { check: false }).status === 0) break;
      await sleep(1);
    }
    address = docker(["inspect", "-f", `{{(index .NetworkSettings.Networks "${name}").IPAddress}}`, name]);
    return kubectl(["get", "nodes", "--no-headers"]).replace(/\s+/g, " ");
  })]);

  await step("prepare namespace, secrets, deploy account and images", async () => {
    const images = [...releases.flatMap(tag => components.map(item => `aetherpay-${item}:${tag}`)), "postgres:17", "redis:7", pebbleImage];
    const archive = `/tmp/images.tar`;
    const platform = `linux/${docker(["info", "--format", "{{.Architecture}}"]).replace("x86_64", "amd64").replace("aarch64", "arm64")}`;
    await new Promise((resolve, reject) => {
      const save = spawn("docker", ["save", "--platform", platform, ...images], { stdio: ["ignore", "pipe", "inherit"] });
      const load = spawn("docker", ["exec", "-i", name, "sh", "-c", `cat > ${archive} && ctr -n k8s.io images import ${archive} && rm ${archive}`], { stdio: ["pipe", "ignore", "inherit"] });
      save.stdout.pipe(load.stdin);
      load.once("close", code => code === 0 ? resolve() : reject(new Error("Image import failed.")));
    });
    for (const manifest of ["namespace", "traefik-config"]) kubectl(["apply", "-f", "-"], { input: file(`deploy/kubernetes/${manifest}.yaml`) });
    const script = path => docker(["exec", "-i", name, "sh", "-s"], { input: file(`deploy/kubernetes/${path}`) });
    script("create-secrets.sh");
    assert.match(script("create-secrets.sh"), /Left unchanged/);
    kubectl(["apply", "-f", "-"], { input: file("deploy/kubernetes/deployer.yaml") });
    docker(["exec", "-i", name, "sh", "-c", "umask 022; cat > /etc/rancher/k3s/deployer.yaml"], { input: script("deployer-kubeconfig.sh") });
    const can = (...args) => kubectl(["--kubeconfig", "/etc/rancher/k3s/deployer.yaml", "auth", "can-i", ...args], { check: false }).output.match(/^(yes|no)\b/m)?.[1];
    assert.equal(can("update", "deployments"), "yes");
    for (const refused of [["get", "nodes"], ["get", "secrets", "-n", "kube-system"], ["create", "pods", "--subresource=exec"], ["create", "namespaces"], ["create", "clusterrolebindings"]]) assert.equal(can(...refused), "no", refused.join(" "));
    const root = k(["run", "root-pod", "--image=redis:7", "--privileged"], { check: false });
    assert(root.status !== 0 && /violates PodSecurity/.test(root.output), "The namespace should refuse privileged pods.");
  });

  await step("install cert-manager and a private ACME authority", async () => {
    await run("docker", helmArgs("k3s.yaml", ["upgrade", "--install", "cert-manager", "oci://quay.io/jetstack/charts/cert-manager", "--version", certManagerVersion,
      "--namespace", "cert-manager", "--create-namespace", "--set", "crds.enabled=true", "--wait", "--timeout", "4m"]));
    // Pebble is Let's Encrypt's own test server. It speaks the same protocol and really fetches the HTTP-01 challenge.
    const holder = docker(["create", pebbleImage]);
    const tar = spawnSync("docker", ["cp", `${holder}:/test/certs/pebble.minica.pem`, "-"], { encoding: "utf8" }).stdout;
    docker(["rm", holder]);
    publicArgs = Buffer.from(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n?/.exec(tar)[0]).toString("base64");
    const traefik = kubectl(["-n", "kube-system", "get", "service", "traefik", "-o", "jsonpath={.spec.clusterIP}"]);
    kubectl(["apply", "-f", "-"], { input: JSON.stringify({ apiVersion: "v1", kind: "List", items: [
      { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "coredns-custom", namespace: "kube-system" }, data: { "test.server": `example.test:53 {\n  hosts {\n    ${traefik} ${domain}\n  }\n}\n` } },
      { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "pebble", namespace: "cert-manager" }, data: { "config.json": JSON.stringify({ pebble: {
        listenAddress: "0.0.0.0:14000", managementListenAddress: "0.0.0.0:15000", certificate: "/test/certs/localhost/cert.pem", privateKey: "/test/certs/localhost/key.pem", httpPort: 80, tlsPort: 443 } }) } },
      { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "pebble", namespace: "cert-manager" }, spec: { selector: { matchLabels: { app: "pebble" } }, template: { metadata: { labels: { app: "pebble" } }, spec: {
        containers: [{ name: "pebble", image: pebbleImage, imagePullPolicy: "Never", args: ["-config", "/config/config.json"], env: [{ name: "PEBBLE_VA_NOSLEEP", value: "1" }], volumeMounts: [{ name: "config", mountPath: "/config" }] }],
        volumes: [{ name: "config", configMap: { name: "pebble" } }] } } } },
      { apiVersion: "v1", kind: "Service", metadata: { name: "pebble", namespace: "cert-manager" }, spec: { selector: { app: "pebble" }, ports: [{ name: "acme", port: 14000 }, { name: "management", port: 15000 }] } },
    ] }) });
    kubectl(["-n", "kube-system", "rollout", "restart", "deployment/coredns"]);
    kubectl(["-n", "kube-system", "rollout", "status", "deployment/coredns", "--timeout=90s"]);
    kubectl(["-n", "cert-manager", "rollout", "status", "deployment/pebble", "--timeout=60s"]);
  });

  await step("install the chart with the restricted deploy account", async () => {
    await run("docker", helmArgs("deployer.yaml", ["-n", "aetherpay", ...upgrade(releases[0], ["--timeout", "5m"])]));
    allReady();
  });

  await step("issue the HTTPS certificate over ACME HTTP-01", async () => {
    k(["wait", "certificate/aetherpay-tls", "--for=condition=Ready", "--timeout=120s"]);
    authority = docker(["run", "--rm", "--network", `container:${name}`, `aetherpay-api:${releases[0]}`, "node", "-e",
      `process.env.NODE_TLS_REJECT_UNAUTHORIZED="0";fetch("https://${kubectl(["-n", "cert-manager", "get", "service", "pebble", "-o", "jsonpath={.spec.clusterIP}"])}:15000/roots/0").then(r=>r.text()).then(t=>process.stdout.write(t))`]);
    assert.match(authority, /BEGIN CERTIFICATE/);
  });

  await step("restricted networking", () => {
    k(["run", "stranger", `--image=aetherpay-api:${releases[0]}`, "--restart=Never", "--overrides", JSON.stringify({ spec: { securityContext: { runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
      containers: [{ name: "stranger", image: `aetherpay-api:${releases[0]}`, command: ["sleep", "600"], securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } } }] } })]);
    k(["wait", "pod/stranger", "--for=condition=Ready", "--timeout=60s"]);
    const clusterIp = service => k(["get", "service", service, "-o", "jsonpath={.spec.clusterIP}"]);
    const [postgres, redis] = ["aetherpay-postgres", "aetherpay-redis"].map(clusterIp);
    assert(connects("deployment/aetherpay-worker", "aetherpay-postgres", 5432), "Service discovery from the worker failed.");
    assert(!connects("pod/stranger", postgres, 5432) && !connects("pod/stranger", redis, 6379), "An unrelated pod reached the data services.");
    assert(connects("deployment/aetherpay-worker", "1.1.1.1", 443), "The worker needs internet access for webhooks.");
    assert(!connects("deployment/aetherpay-worker", "10.43.0.1", 443), "The worker reached the Kubernetes API.");
    assert(!connects("deployment/aetherpay-worker", address, 6443), "The worker reached a private address.");
    k(["delete", "pod", "stranger", "--now"]);
    const exposed = kubectl(["get", "services", "-A", "-o", "jsonpath={range .items[?(@.spec.type!=\"ClusterIP\")]}{.metadata.name}{end}"]);
    assert.equal(exposed, "traefik", "Only the ingress may be reachable from outside.");
  });

  await step("application, worker delivery and tenant isolation", () => {
    for (const [user, password, merchant, role] of [[users.SMOKE_USERNAME, users.SMOKE_PASSWORD, "demo", "system_admin"], [users.SMOKE_OTHER_USERNAME, users.SMOKE_OTHER_PASSWORD, "other", "merchant_admin"]]) {
      k(["exec", "-i", "deployment/aetherpay-api", "-c", "api", "--", "sh", "-c", `read -r DASHBOARD_PASSWORD; export DASHBOARD_PASSWORD; exec node apps/backend-core/dist/tools/provisionDashboard.js ${user} ${merchant} ${role}`], { input: `${password}\n` });
    }
    return inApi("scripts/api-smoke.mjs", users).split("\n").at(-1);
  });

  await step("ingress routing and client addresses", () => {
    const script = file("scripts/k8s-edge-smoke.mjs");
    const surface = docker([...edge("surface"), "-"], { input: script });
    return `${surface} ${docker([...edge("another-client", ["--ip", address.replace(/\d+$/, "77")]), "-"], { input: script })}`;
  });

  if (process.env.SKIP_BROWSER !== "true") await step("browser demo through the ingress", async () => {
    const port = docker(["port", name, "443"]).split(":").at(-1);
    return (await run(process.execPath, ["scripts/demo-smoke.cjs"], { env: { ...process.env, FRONTEND_URL: `https://${domain}`, HOST_RESOLVER_RULES: `MAP ${domain}:443 127.0.0.1:${port}`, ALLOW_TEST_CERTIFICATE: "true" } })).trim();
  });

  await step("rolling update under load", () => withoutDowntime(async () => {
    await run("docker", helmArgs("deployer.yaml", ["-n", "aetherpay", ...upgrade(releases[1], ["--timeout", "4m"])]));
    for (const component of components) { rollout(`deployment/aetherpay-${component}`); assert.equal(imageOf(component), `aetherpay-${component}:${releases[1]}`); }
  }));

  await step("failed release keeps serving, then Helm rollback", () => withoutDowntime(async () => {
    const failed = helm(upgrade("missing", ["--timeout", "30s"]), { check: false });
    assert.notEqual(failed.status, 0, "A release whose image does not exist must fail.");
    assert.match(k(["get", "pods"]), /ErrImage|ImagePullBackOff|ErrImageNeverPull/);
    await run("docker", helmArgs("deployer.yaml", ["-n", "aetherpay", "rollback", "aetherpay", "--wait", "--timeout", "4m"]));
    for (const component of components) { rollout(`deployment/aetherpay-${component}`); assert.equal(imageOf(component), `aetherpay-${component}:${releases[1]}`); }
  }));

  await step("kubectl rollout undo", () => {
    k(["set", "image", "deployment/aetherpay-frontend", "frontend=aetherpay-frontend:missing"]);
    k(["rollout", "undo", "deployment/aetherpay-frontend"]);
    rollout("deployment/aetherpay-frontend");
    assert.equal(imageOf("frontend"), `aetherpay-frontend:${releases[1]}`);
  });

  await step("scale stateless components", async () => {
    k(["scale", "deployment/aetherpay-frontend", "--replicas=3"]);
    k(["scale", "deployment/aetherpay-worker", "--replicas=2"]);
    rollout("deployment/aetherpay-frontend"); rollout("deployment/aetherpay-worker");
    // Kubernetes adds a pod to the Service shortly after it turns ready.
    await sleep(2);
    const ready = k(["get", "endpointslices", "-l", "kubernetes.io/service-name=aetherpay-frontend", "-o", "jsonpath={.items[*].endpoints[?(@.conditions.ready==true)].addresses[0]}"]).split(" ");
    assert.equal(ready.length, 3);
    assert.match(helm(["template", "aetherpay", "/charts/aetherpay", "--set", "image.tag=x,ingress.host=a.test,api.replicas=2"], { check: false }).output, /api.replicas must be 0 or 1/);
    // Back to the declared numbers, which also proves a manual scale does not block the next release.
    await run("docker", helmArgs("deployer.yaml", ["-n", "aetherpay", ...upgrade(releases[1], ["--force-conflicts", "--timeout", "3m"])]));
    assert.equal(k(["get", "deployment", "aetherpay-frontend", "-o", "jsonpath={.spec.replicas}"]), "2");
  });

  const before = ledger();
  assert(Number(before.split("|")[1]) > 0, "The persistence checks need ledger rows.");
  await step("probes: dependency outage without restarts", async () => {
    const restarts = () => k(["get", "pods", "-l", "app.kubernetes.io/component=api", "-o", "jsonpath={.items[*].status.containerStatuses[0].restartCount}"]);
    const initial = restarts();
    k(["scale", "statefulset/aetherpay-redis", "--replicas=0"]);
    k(["wait", "pod", "-l", "app.kubernetes.io/component=api", "--for=condition=Ready=false", "--timeout=60s"]);
    // Longer than the liveness limit of 30 seconds.
    await sleep(35);
    assert.equal(restarts(), initial, "Liveness must not restart the API because Redis is down.");
    k(["scale", "statefulset/aetherpay-redis", "--replicas=1"]);
    rollout("statefulset/aetherpay-redis");
    k(["wait", "pod", "-l", "app.kubernetes.io/component=api", "--for=condition=Ready", "--timeout=90s"]);
    return "API left the Service and returned on its own";
  });

  await step("pod recovery and database persistence", () => {
    for (const component of ["postgres", "api", "worker"]) k(["delete", "pod", "-l", `app.kubernetes.io/component=${component}`]);
    allReady();
    assert.equal(ledger(), before);
    return `ledger unchanged (${before})`;
  });

  await step("node restart", async () => {
    docker(["restart", "-t", "30", name]);
    for (let attempt = 0; attempt < 60 && kubectl(["get", "--raw", "/readyz"], { check: false }).status !== 0; attempt += 1) await sleep(1);
    // Pods still show their old state until the kubelet reports again.
    await sleep(15);
    for (let attempt = 0; ; attempt += 1) {
      try { allReady(); assert.equal(ledger(), before); break; } catch (error) { if (attempt === 5) throw error; await sleep(10); }
    }
    return "ledger unchanged";
  });

  await step("scheduled backup, restore and switch", async () => {
    k(["create", "job", "manual-backup", "--from=cronjob/aetherpay-backup"]);
    k(["wait", "job/manual-backup", "--for=condition=Complete", "--timeout=120s"]);
    const dump = /Backup written: \/backups\/(\S+\.dump)/.exec(k(["logs", "job/manual-backup"]))[1];
    kubectl(["apply", "-f", "-"], { input: file("deploy/kubernetes/restore-job.yaml").replaceAll("DUMP_FILE", dump).replaceAll("NEW_DATABASE", "aetherpay_restore") });
    k(["wait", "job/aetherpay-restore", "--for=condition=Complete", "--timeout=120s"]);
    assert.equal(ledger("aetherpay_restore"), before);
    await run("docker", helmArgs("deployer.yaml", ["-n", "aetherpay", ...upgrade(releases[1], ["--set", "postgres.database=aetherpay_restore", "--timeout", "4m"])]));
    allReady();
    return inApi("scripts/recovery-smoke.mjs", users);
  });

  await step("status report", async () => {
    let report = "";
    for (let attempt = 0; attempt < 12 && !/aetherpay-api-\S+\s+api\s+\d+m/.test(report); attempt += 1) {
      if (attempt) await sleep(5);
      report = docker(["exec", "-i", name, "sh", "-s"], { input: file("deploy/kubernetes/status.sh") });
    }
    assert.match(report, /aetherpay-api-\S+\s+api\s+\d+m/, "metrics-server returned no usage.");
    // Traefik's counters restarted with the node, so make one request first.
    docker([...edge("another-client"), "-"], { input: file("scripts/k8s-edge-smoke.mjs"), check: false });
    report = docker(["exec", "-i", name, "sh", "-s"], { input: file("deploy/kubernetes/status.sh") });
    assert.match(report, /aetherpay-aetherpay-api-http: \d/, "Traefik reported no request counts.");
    console.log(report);
  });

  await step("uninstall keeps the data", () => {
    helm(["uninstall", "aetherpay", "--wait"]);
    const claims = k(["get", "pvc", "-o", "name"]).split("\n").map(line => line.split("/")[1]).sort();
    assert.deepEqual(claims, ["aetherpay-backup", "data-aetherpay-postgres-0", "data-aetherpay-redis-0"]);
  });

  await step("reinstall finds the same data", async () => {
    await run("docker", helmArgs("deployer.yaml", ["-n", "aetherpay", ...upgrade(releases[1], ["--timeout", "5m"])]));
    allReady();
    assert.equal(ledger(), before);
    return `ledger unchanged (${before})`;
  });
  console.log(`Kubernetes smoke passed on ${k3sImage} in ${Math.round((Date.now() - began) / 1000)}s.`);
}

try {
  await main();
} catch (error) {
  console.error(error);
  for (const args of [["get", "pods,ingress,certificate,challenge", "-o", "wide"], ["get", "events", "--sort-by=.lastTimestamp"], ["logs", "-l", "app.kubernetes.io/name=aetherpay", "--all-containers", "--prefix", "--tail=20"]]) {
    console.error(k(args, { check: false }).output.split("\n").slice(-40).join("\n"));
  }
  process.exitCode = 1;
} finally {
  if (process.env.KEEP_CLUSTER === "true") console.log(`Cluster kept: ${name}`);
  else {
    docker(["rm", "-f", "-v", name], { check: false });
    docker(["volume", "rm", `${name}-data`, `${name}-config`], { check: false });
    docker(["network", "rm", name], { check: false });
    docker(["image", "rm", ...releases.flatMap(tag => components.map(item => `aetherpay-${item}:${tag}`))], { check: false });
  }
}
