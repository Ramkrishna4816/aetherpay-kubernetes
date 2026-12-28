import { useState } from "react";
import { api, errorMessage, type PaymentReceipt } from "../api";
import { ResourceNotice, Status } from "../dashboard";
import { dateLabel, statusName } from "../resources";

interface Entry { category: "event" | "gateway" | "journal" | "webhook"; id: string; title: string; detail: string | null; status: string | null; at: string }
export interface PendingOperation { kind: string; status: string; updatedAt: string; recoverable: boolean }
export interface TimelineData { entries: Entry[]; pendingOperation: PendingOperation | null }

const categories = { event: "Payment event", gateway: "Gateway call", journal: "Ledger journal", webhook: "Webhook delivery" } as const;
const title = (entry: Entry) => entry.category === "gateway" ? statusName(entry.title) + " request" : entry.title;

export function ResumeOperation({ paymentId, pending, disabled, onResumed }: {
  paymentId: string; pending: PendingOperation; disabled: boolean; onResumed: (receipt?: PaymentReceipt) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function resume() {
    setBusy(true);
    setError("");
    try {
      onResumed(await api<PaymentReceipt>("/api/v1/payment-intents/" + encodeURIComponent(paymentId) + "/recover", { method: "POST" }));
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  return <div className="pending-operation">
    <p><strong>{statusName(pending.kind)} has no confirmed outcome.</strong> {pending.recoverable
      ? "Resuming continues the recorded operation with its original idempotency key, so a saved gateway result is reused."
      : "This operation can only be retried with its original idempotency key."}</p>
    {pending.recoverable && <button className="button" type="button" disabled={disabled || busy} onClick={() => void resume()}>{busy ? "Resuming…" : "Resume pending operation"}</button>}
    <ResourceNotice error={error}/>
  </div>;
}

export function Lifecycle({ data, loading, error }: { data?: TimelineData; loading: boolean; error?: string }) {
  return <section className="detail-section"><h3>Lifecycle history</h3>
    <ResourceNotice loading={loading} error={error}/>
    {data && <ol className="timeline">{data.entries.map(entry => <li key={entry.category + entry.id} className={"timeline-" + entry.category}>
      <div><strong>{title(entry)}</strong>{entry.status && <Status value={entry.status}/>}</div>
      <small>{categories[entry.category]} · {dateLabel(entry.at)}</small>
      {entry.detail && <code>{entry.detail}</code>}
    </li>)}</ol>}
  </section>;
}
