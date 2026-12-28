/** Seed through the same HTTP lifecycle used by clients; never fabricate ledger rows. */
const base = process.env.API_BASE_URL ?? "http://127.0.0.1:3000";
let token: string;
async function post(path: string, body: unknown): Promise<Record<string, string>> {
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID(), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const data = await response.json() as Record<string, string>;
  if (!response.ok) throw new Error(data.message ?? data.error ?? `HTTP ${response.status}`);
  return data;
}
async function seed() {
  const login = await post("/api/auth/login", { username: process.env.DASHBOARD_USERNAME, password: process.env.DASHBOARD_PASSWORD });
  if (!login.token) throw new Error("A dashboard session could not be created.");
  token = login.token;
  const intent = await post("/api/v1/payment-intents", { amount: "5000", currency: "USD" });
  await post(`/api/v1/payments/${intent.id}/confirm`, { token: "tok_visa_valid" });
  await post(`/api/v1/payment-intents/${intent.id}/capture`, {});
  console.log(`[Seed] Created and captured simulated payment ${intent.id}`);
}
seed().catch(error => { console.error(error); process.exitCode = 1; });
