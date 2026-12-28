import { useState, type FormEvent } from "react";
import { api, ApiError, errorMessage, type Payment, type PaymentReceipt } from "../api";
import { ResourceNotice, Status, Table } from "../dashboard";
import { currencies, dateLabel, money, statusName, useResource } from "../resources";
import { Lifecycle, ResumeOperation, type TimelineData } from "./Lifecycle";
import { Trace } from "./ObservabilityConsole";

const apiRoot = "/api/v1/payment-intents";
const instruments = [
  ["tok_visa_valid", "Approved instrument"],
  ["tok_declined", "Issuer decline"],
  ["tok_network_transient", "Transient network failure"],
  ["tok_challenge", "Simulated challenge"],
  ["tok_unknown", "Simulated unknown outcome"],
] as const;
const positiveMinor = "[1-9][0-9]{0,19}";

const operationPrefix = "aetherpay.dashboard.operation.";
function operationKey(identity: string) {
  const storageKey = operationPrefix + identity;
  const prior = sessionStorage.getItem(storageKey);
  if (prior) return prior;
  const key = crypto.randomUUID();
  sessionStorage.setItem(storageKey, key);
  return key;
}
const settleOperation = (identity: string) => sessionStorage.removeItem(operationPrefix + identity);
/** A resumed operation is finished, so its saved keys must not replay for the next one. */
function settlePayment(paymentId: string) {
  for (const name of Object.keys(sessionStorage)) {
    if (name.startsWith(operationPrefix) && name.includes(paymentId)) sessionStorage.removeItem(name);
  }
}
export function CreatePayment({ onCreated, onClose }: { onCreated: (payment: Payment) => void; onClose: () => void }) {
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("USD");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const body = JSON.stringify({ amount, currency });
    try {
      const payment = await api<Payment>(apiRoot, { method: "POST", body, headers: { "Idempotency-Key": operationKey(body) } });
      settleOperation(body);
      onCreated(payment);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  return <section className="panel" aria-labelledby="create-heading">
    <div className="panel-header"><div><h2 id="create-heading">New payment</h2><p>Start a simulated payment intent.</p></div>
      <button type="button" className="button button--secondary" onClick={onClose} disabled={busy}>Close</button></div>
    <form onSubmit={create} className="inline-form">
      <label>Amount in minor units<input autoFocus required inputMode="numeric" pattern={positiveMinor} value={amount}
        onChange={event => setAmount(event.target.value)} placeholder="e.g. 5000" readOnly={busy}/></label>
      <label>Currency<select value={currency} disabled={busy} onChange={event => setCurrency(event.target.value)}>
        {currencies.map(code => <option key={code}>{code}</option>)}</select></label>
      <button type="submit" className="button" disabled={busy}>{busy ? "Creating…" : "Create payment"}</button>
    </form>
    <ResourceNotice error={error}/>
  </section>;
}

type Operation = "confirm" | "challenge" | "capture" | "cancel" | "refunds";
export function CardForm({ payment, revision, onPaymentComplete, onClose, onLedger }: {
  payment: Payment; revision: number; onPaymentComplete: (receipt?: PaymentReceipt) => void; onClose: () => void; onLedger: () => void;
}) {
  const instrumentKey = operationPrefix + payment.id + ":instrument";
  const [token, setToken] = useState(() => sessionStorage.getItem(instrumentKey) ?? instruments[0][0]);
  const [refundAmount, setRefundAmount] = useState("");
  const [busy, setBusy] = useState<Operation | null>(null);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<PaymentReceipt | null>(null);
  const timeline = useResource<TimelineData>("/api/payment-intents/" + encodeURIComponent(payment.id) + "/timeline", revision);
  const pending = timeline.data?.pendingOperation;
  const state = statusName(payment.status);
  const paymentId = encodeURIComponent(payment.id);
  const refundable = BigInt(payment.amount) - BigInt(payment.refundedAmount ?? 0);

  async function operate(operation: Operation, approved = false) {
    setBusy(operation);
    setError("");
    const body = JSON.stringify(operation === "confirm" ? { token } : operation === "challenge" ? { approved } : operation === "refunds" && refundAmount ? { amount: refundAmount } : {});
    if (operation === "confirm") sessionStorage.setItem(instrumentKey, token);
    const path = operation === "confirm" ? "/api/v1/payments/" + paymentId + "/confirm" : apiRoot + "/" + paymentId + "/" + operation;
    const identity = path + ":" + body;
    try {
      const result = await api<PaymentReceipt>(path, { method: "POST", body, headers: { "Idempotency-Key": operationKey(identity) } });
      if (!["Processing", "Unknown", "Pending"].includes(statusName(result.status))) settleOperation(identity);
      setReceipt(result);
      setRefundAmount("");
      onPaymentComplete(result);
    } catch (error) {
      setError(errorMessage(error));
      if (error instanceof ApiError && [402, 409, 503].includes(error.status)) {
        if (error.status === 402) settleOperation(identity);
        onPaymentComplete();
      }
    } finally {
      setBusy(null);
    }
  }

  const trace = receipt?.trace ?? payment.trace ?? [];
  const fields = [
    ["Amount", money(payment.amount, payment.currency)],
    ["Gateway", payment.acquirerId ?? receipt?.settledByAcquirer],
    ["Gateway transaction", payment.gatewayTransactionId ?? receipt?.gatewayTransactionId],
    ["Capture ID", payment.gatewayCaptureId],
    ["Cancellation ID", payment.gatewayCancellationId],
    ["Created", payment.createdAt && dateLabel(payment.createdAt)],
    ["Updated", payment.updatedAt && dateLabel(payment.updatedAt)],
    ["Authorized", payment.authorizedAt && dateLabel(payment.authorizedAt)],
    ["Captured", payment.capturedAt && dateLabel(payment.capturedAt)],
    ["Cancelled", payment.cancelledAt && dateLabel(payment.cancelledAt)],
    ["Refunded", payment.refundedAmount && money(payment.refundedAmount, payment.currency)],
  ];

  return <section className="panel detail" aria-labelledby="payment-heading">
    <div className="panel-header"><div><h2 id="payment-heading">Payment details</h2><code>{payment.id}</code></div>
      <div className="actions"><Status value={payment.status}/><button type="button" className="button button--secondary" onClick={onClose} disabled={Boolean(busy)}>Close</button></div></div>
    <dl className="data-list">{fields.filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {pending && <ResumeOperation paymentId={payment.id} pending={pending} disabled={Boolean(busy)} onResumed={result => {
      settlePayment(payment.id);
      setError("");
      setReceipt(result ?? null);
      onPaymentComplete(result);
    }}/>}
    {payment.reason && <p className="notice">{payment.reason}</p>}
    <div className="actions detail-actions">
      {(state === "Awaiting authorization" || state === "Processing" && !pending?.recoverable) && <form className="inline-form" onSubmit={event => { event.preventDefault(); void operate("confirm"); }}>
        <label>Simulated instrument<select value={token} disabled={Boolean(busy) || state === "Processing"} onChange={event => setToken(event.target.value)}>
          {instruments.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <button className="button" type="submit" disabled={Boolean(busy)}>{state === "Processing" ? "Check authorization" : "Authorize payment"}</button>
      </form>}
      {state === "Action required" && <div className="actions">
        <button className="button" type="button" disabled={Boolean(busy)} onClick={() => void operate("challenge", true)}>Approve simulated challenge</button>
        <button className="button button--secondary" type="button" disabled={Boolean(busy)} onClick={() => void operate("challenge", false)}>Decline simulated challenge</button>
      </div>}
      {state === "Authorized" && <>
        <button className="button" type="button" disabled={Boolean(busy)} onClick={() => void operate("capture")}>Capture</button>
        <button className="button button--secondary" type="button" disabled={Boolean(busy)} onClick={() => void operate("cancel")}>Cancel authorization</button>
      </>}
      {(state === "Captured" || state === "Partially refunded") && <form className="inline-form" onSubmit={event => { event.preventDefault(); void operate("refunds"); }}>
        <label>Refund amount in minor units<input inputMode="numeric" pattern={positiveMinor} value={refundAmount} readOnly={Boolean(busy)}
          onChange={event => setRefundAmount(event.target.value)} placeholder="Blank refunds the remainder"/></label>
        <button className="button" type="submit" disabled={Boolean(busy)}>Refund</button>
        <small className="muted">Available {money(refundable.toString(), payment.currency)}</small>
      </form>}
      <button className="button button--secondary" type="button" onClick={onLedger}>View ledger</button>
    </div>
    {busy && <p role="status" className="notice">Processing…</p>}
    <ResourceNotice error={error}/>
    {receipt && <p role="status" className="notice">Last operation: {statusName(receipt.status)}</p>}
    {Boolean(payment.refunds?.length) && <section className="detail-section"><h3>Refund history</h3>
      <Table label="Refund history" headers={["Refund ID", "Gateway refund", "Amount", "Date"]}>
        {payment.refunds?.map(refund => <tr key={refund.refundId}><td><code>{refund.refundId}</code></td>
          <td><code>{refund.gatewayRefundId}</code></td><td>{money(refund.amount, payment.currency)}</td><td>{dateLabel(refund.createdAt)}</td></tr>)}
      </Table></section>}
    {Boolean(trace.length) && <section className="detail-section"><h3>Gateway execution</h3><Trace spans={trace}/></section>}
    <Lifecycle {...timeline}/>
  </section>;
}

