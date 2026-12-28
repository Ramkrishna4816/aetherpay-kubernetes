import { useState } from "react";
import { api, ApiError, errorMessage, type Payment, type PaymentReceipt, type TraceSpan } from "../api";
import { ResourceNotice, Status, Table } from "../dashboard";

const paymentCount = 4;
interface Step { id: string; status: string; gateway: string; stripeErrors: number; circuit: string }
interface GatewayStates { gateways: { id: string; circuitState: string }[] }

const post = <T,>(path: string, body: object) => api<T>(path, {
  method: "POST", body: JSON.stringify(body), headers: { "Idempotency-Key": crypto.randomUUID() },
});
const stripeCircuit = async () => (await api<GatewayStates>("/api/gateways")).gateways.find(gateway => gateway.id === "STRIPE")?.circuitState ?? "Unknown";

export function FailoverDemo({ stripe, onChanged }: {
  stripe?: { failureRate: number; latencyMs: number; forceDecline: boolean }; onChanged: () => void }) {
  const [steps, setSteps] = useState<Step[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  async function run() {
    setBusy(true);
    setError("");
    setSteps([]);
    setDone(false);
    const problems: string[] = [];
    try {
      await post("/api/gateways/STRIPE/reset", {});
      await post("/api/v1/chaos/update", { acquirer: "STRIPE", config: { latencyMs: 0, failureRate: 1, forceDecline: false } });
      for (let index = 0; index < paymentCount; index += 1) {
        const payment = await post<Payment>("/api/v1/payment-intents", { amount: "2500", currency: "USD" });
        const receipt = await post<PaymentReceipt>("/api/v1/payments/" + payment.id + "/confirm", { token: "tok_visa_valid" });
        const failedOnStripe = (span: TraceSpan) => span.status === "ERROR" && span.name.endsWith("STRIPE");
        const step = { id: payment.id, status: receipt.status, gateway: receipt.settledByAcquirer ?? "—", stripeErrors: receipt.trace?.filter(failedOnStripe).length ?? 0, circuit: await stripeCircuit() };
        setSteps(current => [...current, step]);
      }
      setDone(true);
    } catch (error) {
      problems.push(errorMessage(error));
    }
    try {
      // Put back whatever fault settings were active before the run.
      await post("/api/v1/chaos/update", { acquirer: "STRIPE", config: stripe });
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) problems.push("STRIPE fault settings were not restored. " + errorMessage(error));
    }
    setError(problems.join(" "));
    setBusy(false);
    onChanged();
  }

  return <section className="panel" aria-labelledby="failover-heading">
    <div className="panel-header"><div><h2 id="failover-heading">Failover demonstration</h2>
      <p>Takes simulated STRIPE offline, then authorizes {paymentCount} real sandbox payments through the live routing path.</p></div>
      <button className="button" type="button" disabled={busy || !stripe} onClick={() => void run()}>{busy ? "Running…" : "Run demonstration"}</button></div>
    <ResourceNotice error={error}/>
    {Boolean(steps.length) && <Table label="Failover demonstration results" headers={["Payment", "Result", "Authorized by", "Failed STRIPE attempts", "STRIPE circuit after"]}>
      {steps.map((step, index) => <tr key={step.id}><td>{index + 1}<small><code>{step.id}</code></small></td><td><Status value={step.status}/></td>
        <td><strong>{step.gateway}</strong></td><td>{step.stripeErrors}</td><td><Status value={step.circuit}/></td></tr>)}
    </Table>}
    {done && <p role="status" className="notice">Three failed payments open the STRIPE circuit, so the fourth goes straight to the next gateway. Fault settings are restored;
      the circuit stays open until its cooldown ends or you reset it on the Gateways page.</p>}
  </section>;
}
