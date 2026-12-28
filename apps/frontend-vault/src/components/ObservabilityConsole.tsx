import { useState, type FormEvent } from "react";
import { api, errorMessage, type TraceSpan } from "../api";
import { PageTitle, ResourceNotice, Status, Table } from "../dashboard";
import { FailoverDemo } from "./FailoverDemo";
import { dateLabel, numberFormat, statusName, useResource } from "../resources";

const acquirers = ["STRIPE", "ADYEN", "CHECKOUT"] as const;
type Acquirer = typeof acquirers[number];
interface ChaosConfig { latencyMs: number; failureRate: number; forceDecline: boolean }
type ChaosState = Record<Acquirer, ChaosConfig>;

export function Trace({ spans }: { spans: TraceSpan[] }) {
  const max = Math.max(1, ...spans.map(span => span.durationMs));
  return <div className="trace-list">{spans.map((span, index) => <div className="trace-row" key={span.id + index}>
    <strong>{span.name}</strong><Status value={span.status}/><code>{span.durationMs} ms</code>
    <progress aria-label={span.name + " duration"} value={span.durationMs} max={max}/>
  </div>)}</div>;
}

interface GatewayData {
  gateways: { id: string; circuitState: string; feeBps: number; consecutiveFailures: number | null; reason: string | null; retryAt: string | null }[];
  circuit: { failureThreshold: number; cooldownMs: number };
  routing: { currency: string; priority: string[] }[];
  executions: { id: string; paymentIntentId: string; operation: string; outcome: string; trace: TraceSpan[]; createdAt: string }[];
}
export function Gateways({ writable = false }: { writable?: boolean }) {
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState("");
  const { data, loading, error } = useResource<GatewayData>("/api/gateways", revision);
  const [actionError, setActionError] = useState("");
  const execution = data?.executions.find(item => item.id === selection);
  async function reset(id: string) {
    setActionError("");
    try {
      await api("/api/gateways/" + id + "/reset", { method: "POST" });
      setRevision(value => value + 1);
    } catch (error) {
      setActionError(errorMessage(error));
    }
  }
  return <>
    <PageTitle eyebrow="Infrastructure" title="Gateways" description="Inspect routing order, circuit state, and recent execution traces."
      action={<button className="button button--secondary" type="button" onClick={() => setRevision(value => value + 1)}>Refresh</button>}/>
    <ResourceNotice loading={loading} error={error}/>
    {data && <>
      <section className="panel"><div className="panel-header"><div><h2>Simulated gateways</h2><p>Each circuit opens after {data.circuit.failureThreshold} consecutive failed payments and allows a trial payment after {data.circuit.cooldownMs / 1000} seconds. State is held by this API process, separately for each merchant.</p></div></div>
        <ResourceNotice error={actionError}/>
        <Table label="Simulated gateways" headers={["Gateway", "Circuit", "Detail", "Fee", ...(writable ? ["Action"] : [])]}>{data.gateways.map(gateway => <tr key={gateway.id}>
          <td><strong>{gateway.id}</strong></td><td><Status value={gateway.circuitState}/></td><td>{gateway.reason ?? (gateway.consecutiveFailures === null ? "Testing recovery" : `${gateway.consecutiveFailures} consecutive failures`)}
            {gateway.retryAt && <small>Trial allowed after {dateLabel(gateway.retryAt)}</small>}</td><td className="amount">{gateway.feeBps} bps</td>
          {writable && <td><button className="button button--secondary" type="button" aria-label={"Reset " + gateway.id + " circuit"} onClick={() => void reset(gateway.id)}>Reset</button></td>}
        </tr>)}</Table>
      </section>
      <section className="panel"><div className="panel-header"><div><h2>Routing priority</h2><p>Gateway order by payment currency.</p></div></div>
        <Table label="Routing priority" headers={["Currency", "Gateway order"]}>{data.routing.map(route => <tr key={route.currency}>
          <td>{route.currency}</td><td>{route.priority.join(" → ")}</td>
        </tr>)}</Table>
      </section>
      {execution && <section className="panel detail"><div className="panel-header"><div><h2>Gateway execution trace</h2><p><code>{execution.paymentIntentId}</code></p></div>
        <button type="button" className="button button--secondary" onClick={() => setSelection("")}>Close</button></div>
        {execution.trace?.length ? <Trace spans={execution.trace}/> : <ResourceNotice empty="This execution did not record a gateway span."/>}
      </section>}
      <section className="panel"><div className="panel-header"><div><h2>Recent executions</h2><p>State and timings recorded for payment operations.</p></div></div>
        <ResourceNotice empty={!data.executions.length ? "No gateway executions yet." : undefined}/>
        {Boolean(data.executions.length) && <Table label="Recent gateway executions" headers={["Payment", "Operation", "Outcome", "Created", "Trace"]}>
          {data.executions.map(item => <tr key={item.id}><td><code>{item.paymentIntentId}</code></td><td>{statusName(item.operation)}</td>
            <td><Status value={item.outcome}/></td><td>{dateLabel(item.createdAt)}</td>
            <td><button className="text-button" type="button" onClick={() => setSelection(item.id)}>Inspect trace</button></td></tr>)}
        </Table>}
      </section>
    </>}
  </>;
}

function ChaosCard({ acquirer, initial, writable, onSave }: {
  acquirer: Acquirer; initial: ChaosConfig; writable: boolean; onSave: (acquirer: Acquirer, config: ChaosConfig) => Promise<void>;
}) {
  const [latency, setLatency] = useState(String(initial.latencyMs));
  const [failureRate, setFailureRate] = useState(String(Number((initial.failureRate * 100).toPrecision(15))));
  const [forceDecline, setForceDecline] = useState(initial.forceDecline);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await onSave(acquirer, { latencyMs: Number(latency), failureRate: Number(failureRate) / 100, forceDecline });
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }
  return <form className="gateway-card" onSubmit={submit}>
    <h3>{acquirer}</h3>
    <fieldset disabled={busy || !writable}>
      <label>Injected latency (ms)<input type="number" required min="0" max="5000" step="1" value={latency} onChange={event => setLatency(event.target.value)}/></label>
      <label>Network failure rate (%)<input type="number" required min="0" max="100" step="any" value={failureRate} onChange={event => setFailureRate(event.target.value)}/></label>
      <label className="checkbox"><input type="checkbox" checked={forceDecline} onChange={event => setForceDecline(event.target.checked)}/> Force issuer decline</label>
      {writable && <button className="button" type="submit">{busy ? "Saving…" : "Save " + acquirer}</button>}
    </fieldset>
    <ResourceNotice error={error}/>
  </form>;
}

export function Chaos({ writable = false }: { writable?: boolean }) {
  const [revision, setRevision] = useState(0);
  const [overrides, setOverrides] = useState<ChaosState | null>(null);
  const [notice, setNotice] = useState("");
  const { data, loading, error } = useResource<ChaosState>("/api/v1/chaos/status", revision);
  const config = overrides ?? data;

  async function save(acquirer: Acquirer, config: ChaosConfig) {
    const result = await api<{ chaosState: ChaosState }>("/api/v1/chaos/update", { method: "POST", body: JSON.stringify({ acquirer, config }) });
    setOverrides(result.chaosState);
    setNotice("Saved settings for " + acquirer + ".");
  }

  return <>
    <PageTitle eyebrow="Infrastructure" title="Chaos testing" description="Inject latency, network failures, or declines into simulated gateways."
      action={<button className="button button--secondary" type="button" onClick={() => { setOverrides(null); setNotice(""); setRevision(value => value + 1); }}>Refresh</button>}/>
    {writable && <FailoverDemo stripe={config?.STRIPE} onChanged={() => { setOverrides(null); setRevision(value => value + 1); }}/>}
    <section className="panel"><div className="panel-header"><div><h2>Failure laboratory</h2>
      <p>{writable ? "Changes affect only this merchant's simulated payments, on this API process." : "A system administrator can update these settings."}</p></div></div>
      <ResourceNotice loading={loading} error={error}/>
      {notice && <p role="status" className="notice">{notice}</p>}
      {config && <div className="gateway-grid">{acquirers.map(acquirer => <ChaosCard acquirer={acquirer} initial={config[acquirer]} writable={writable}
        key={acquirer + JSON.stringify(config[acquirer])} onSave={save}/>)}</div>}
    </section>
  </>;
}

interface Health {
  status: string;
  postgres: string;
  redis: string;
  worker: (Record<string, unknown> & { status?: string; heartbeat?: { publisher?: string | null; delivery?: string | null } }) | null;
  merchant: { unresolvedOperations: number; deliveries: Record<string, number> };
  metrics: Record<string, number | string> | null;
}
const healthMetrics = [
  ["requests", "HTTP requests"],
  ["responses4xx", "Client errors"],
  ["responses5xx", "Server errors"],
  ["gatewayRetries", "Gateway retries"],
  ["gatewayFailovers", "Gateway failovers"],
  ["circuitBreakerTrips", "Circuit breaker trips"],
  ["reconciliationDiscrepancies", "Reconciliation discrepancies"],
  ["uptimeSeconds", "Uptime (seconds)"],
  ["totalLatencyMs", "Cumulative request latency (ms)"],
  ["startedAt", "Process started"],
];
export function SystemHealth() {
  const [revision, setRevision] = useState(0);
  const { data, loading, error } = useResource<Health>("/api/health/details", revision);
  const worker = typeof data?.worker === "object" ? data.worker : null;
  const metrics = data?.metrics;
  return <>
    <PageTitle eyebrow="Infrastructure" title="System health" description="Service connectivity, background processing, and API process metrics."
      action={<button className="button button--secondary" type="button" onClick={() => setRevision(value => value + 1)}>Refresh</button>}/>
    <ResourceNotice loading={loading} error={error}/>
    {data && <>
      <section className="panel"><div className="panel-header"><div><h2>Service status</h2><p>Latest checks from the API.</p></div></div>
        <dl className="data-list">
          <div><dt>API</dt><dd><Status value={data.status}/></dd></div>
          <div><dt>PostgreSQL</dt><dd><Status value={data.postgres}/></dd></div>
          <div><dt>Redis</dt><dd><Status value={data.redis}/></dd></div>
          {worker && <>
            <div><dt>Webhook worker</dt><dd><Status value={worker.status ?? "unknown"}/></dd></div>
            <div><dt>Publisher heartbeat</dt><dd>{dateLabel(worker.heartbeat?.publisher)}</dd></div>
            <div><dt>Delivery heartbeat</dt><dd>{dateLabel(worker.heartbeat?.delivery)}</dd></div>
          </>}
        </dl>
      </section>
      <section className="panel"><div className="panel-header"><div><h2>Your operations</h2><p>Work recorded for this merchant.</p></div></div>
        <dl className="data-list">
          <div><dt>Operations awaiting an outcome</dt><dd>{numberFormat.format(data.merchant.unresolvedOperations)}</dd></div>
          {Object.entries(data.merchant.deliveries).map(([state, count]) => <div key={state}><dt>Webhooks: {statusName(state).toLowerCase()}</dt><dd>{numberFormat.format(count)}</dd></div>)}
        </dl>
      </section>
      {worker && "pending" in worker && <section className="panel"><div className="panel-header"><div><h2>Webhook worker details</h2></div></div>
        <dl className="data-list">{Object.entries(worker).filter(([key, value]) => key !== "status" && ["string", "number", "boolean"].includes(typeof value)).map(([key, value]) => <div key={key}>
          <dt>{statusName(key)}</dt><dd>{typeof value === "number" ? numberFormat.format(value) : String(value)}</dd>
        </div>)}</dl>
      </section>}
      {metrics && <section className="panel"><div className="panel-header"><div><h2>API process metrics</h2><p>Counters apply to the observable API process and reset when it restarts.</p></div></div>
        <dl className="data-list">{healthMetrics.filter(([key]) => metrics[key] !== undefined).map(([key, label]) => {
          const value = metrics[key];
          return <div key={key}><dt>{label}</dt><dd>{key === "startedAt" ? dateLabel(value) : typeof value === "number" ? numberFormat.format(value) : value}</dd></div>;
        })}</dl>
      </section>}
    </>}
  </>;
}

