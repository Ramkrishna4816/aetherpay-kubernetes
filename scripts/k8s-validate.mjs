// Lints the chart, checks every manifest against the Kubernetes schemas and keeps generated files in step.
// "--write" regenerates deploy/kubernetes/aetherpay.yaml. Needs only Docker and Node.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = path => readFileSync(root + path, "utf8").replaceAll("\r\n", "\n");
const rendered = "deploy/kubernetes/aetherpay.yaml";
const problems = [];

function docker(args, input) {
  const result = spawnSync("docker", ["run", "--rm", "-i", ...args], { input, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) problems.push(`${args.join(" ")}\n${result.stdout}${result.stderr}`);
  return result.stdout;
}
const helm = (...args) => docker(["-v", `${root}deploy/helm:/charts:ro`, "alpine/helm:4.3.3", ...args]).replaceAll("\r\n", "\n");
const values = environment => ["-f", `/charts/aetherpay/values-${environment}.yaml`, "--set", "image.tag=RELEASE"];

for (const script of ["10-application-role.sh", "backup.sh"]) {
  if (read(`deploy/postgres/${script}`) !== read(`deploy/helm/aetherpay/files/${script}`)) problems.push(`${script} differs between deploy/postgres and the chart. Copy it across.`);
}
const manifests = readdirSync(`${root}deploy/kubernetes`).filter(name => name.endsWith(".yaml") && name !== "aetherpay.yaml").map(name => read(`deploy/kubernetes/${name}`));
for (const environment of ["dev", "prod"]) {
  helm("lint", "--strict", "/charts/aetherpay", ...values(environment));
  manifests.push(helm("template", "aetherpay", "/charts/aetherpay", "--namespace", "aetherpay", ...values(environment)));
}
const header = "# Generated from the Helm chart by \"npm run k8s:render\". Do not edit.\n# Replace RELEASE, aetherpay.example.com and ops@example.com before applying.\n";
const expected = header + manifests.at(-1);
if (process.argv.includes("--write")) writeFileSync(root + rendered, expected);
else if (read(rendered) !== expected) problems.push(`${rendered} is out of date. Run "npm run k8s:render".`);

// Traefik, cert-manager and K3s types have no built-in schema. The cluster test checks those for real.
console.log(docker(["ghcr.io/yannh/kubeconform:v0.8.0", "-strict", "-summary", "-kubernetes-version", "1.34.0", "-skip", "Middleware,Issuer,HelmChartConfig"], manifests.join("\n---\n")).trim());
if (problems.length) {
  console.error(problems.join("\n\n"));
  process.exitCode = 1;
} else console.log("Chart and manifests are valid.");
