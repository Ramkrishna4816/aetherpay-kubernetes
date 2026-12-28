import { useState, type FormEvent } from "react";
import { api, errorMessage, query } from "../api";
import { PageTitle, Pagination, ResourceNotice, Status, Table } from "../dashboard";
import { dateLabel, useResource } from "../resources";

function OneTimeSecret({ label, value, onDismiss }: { label: string; value: string; onDismiss: () => void }) {
  const [copyResult, setCopyResult] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopyResult("Copied.");
    } catch {
      setCopyResult("Select and copy the value manually.");
    }
  }
  return <div className="secret-card">
    <label>{label}<input readOnly spellCheck={false} value={value} className="mono" onFocus={event => event.currentTarget.select()}/></label>
    <p>Copy this secret now. It is displayed once.</p>
    <div className="actions"><button type="button" className="button button--secondary" onClick={() => void copy()}>Copy secret</button>
      <button type="button" className="button button--quiet" onClick={onDismiss}>Dismiss</button><span role="status">{copyResult}</span></div>
  </div>;
}

interface Endpoint { id: string; url: string; active: boolean; createdAt: string }
interface CreatedEndpoint extends Endpoint { signingSecret: string }
interface Delivery {
  id: string;
  eventId: string;
  eventType: string;
  endpointId: string;
  endpointUrl: string;
  status: string;
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  deliveredAt: string | null;
  nextAttemptAt: string | null;
  updatedAt: string;
}
interface Attempt { attemptNumber: number; startedAt: string; finishedAt: string | null; httpStatus: number | null; outcome: string | null }
interface DeliveryDetail extends Delivery { history: Attempt[] }

const webhookRoot = "/api/webhooks";
const deliveryStates = ["pending", "sending", "delivered", "dead_letter"] as const;

const pageSize = 20;
const demoReceivers = [
  ["demo-receiver:healthy", "Healthy — accepts every event"],
  ["demo-receiver:recovering", "Recovering — fails the first attempt"],
  ["demo-receiver:rejecting", "Rejecting — dead-letters until replayed"],
] as const;

export function Webhooks({ demo }: { demo: boolean }) {
  const emptyUrl = demo ? demoReceivers[0][0] : "";
  const [url, setUrl] = useState<string>(emptyUrl);
  const [offset, setOffset] = useState(0);
  const [secret, setSecret] = useState("");
  const [selection, setSelection] = useState("");
  const [status, setStatus] = useState("");
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const endpoints = useResource<{ endpoints: Endpoint[] }>(webhookRoot + "/endpoints", revision);
  const deliveries = useResource<{ deliveries: Delivery[]; total: number }>(query(webhookRoot + "/deliveries", { status, limit: pageSize, offset }), revision);
  const detail = useResource<DeliveryDetail>(selection ? webhookRoot + "/deliveries/" + encodeURIComponent(selection) : null, revision);

  async function mutate(id: string, action: () => Promise<void>) {
    setBusy(id);
    setError("");
    setNotice("");
    try {
      await action();
      setRevision(value => value + 1);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy("");
    }
  }
  function create(event: FormEvent) {
    event.preventDefault();
    void mutate("create", async () => {
      const endpoint = await api<CreatedEndpoint>(webhookRoot + "/endpoints", { method: "POST", body: JSON.stringify({ url: url.trim() }) });
      setSecret(endpoint.signingSecret);
      setUrl(emptyUrl);
      setNotice("Webhook endpoint registered.");
    });
  }
  function toggle(endpoint: Endpoint) {
    void mutate(endpoint.id, async () => {
      await api(webhookRoot + "/endpoints/" + encodeURIComponent(endpoint.id), { method: "PATCH", body: JSON.stringify({ active: !endpoint.active }) });
      setNotice(endpoint.active ? "Endpoint disabled." : "Endpoint enabled.");
    });
  }
  function resend(id: string, action: "replay" | "retry") {
    void mutate(id, async () => {
      await api(webhookRoot + "/deliveries/" + encodeURIComponent(id) + "/" + action, { method: "POST" });
      setNotice(action === "replay" ? "Delivery queued for replay." : "Delivery queued for an immediate retry.");
    });
  }

  return <>
    <PageTitle eyebrow="Infrastructure" title="Webhooks" description="Manage destinations and inspect signed event delivery attempts."
      action={<button className="button button--secondary" type="button" onClick={() => setRevision(value => value + 1)}>Refresh</button>}/>
    <ResourceNotice error={error}/>
    {notice && <p role="status" className="notice">{notice}</p>}
    <section className="panel"><div className="panel-header"><div><h2>Webhook endpoints</h2><p>Active endpoints receive new payment events.</p></div></div>
      <form className="inline-form filters" onSubmit={create}>
        {demo ? <label>Built-in receiver<select value={url} disabled={Boolean(busy)} onChange={event => setUrl(event.target.value)}>
          {demoReceivers.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        : <label>Endpoint URL<input type="url" required readOnly={Boolean(busy)} value={url} onChange={event => setUrl(event.target.value)}
          placeholder="https://merchant.example/events" maxLength={2048}/></label>}
        <button className="button" type="submit" disabled={Boolean(busy)}>{busy === "create" ? "Adding…" : "Add endpoint"}</button>
      </form>
      {secret && <OneTimeSecret key={secret} label="Webhook signing secret" value={secret} onDismiss={() => setSecret("")}/>}
      <ResourceNotice loading={endpoints.loading} error={endpoints.error} empty={endpoints.data?.endpoints.length === 0 ? "No webhook endpoints have been registered." : undefined}/>
      {Boolean(endpoints.data?.endpoints.length) && <Table label="Webhook endpoints" headers={["Endpoint", "Status", "Created", "Action"]}>
        {endpoints.data?.endpoints.map(endpoint => <tr key={endpoint.id}><td className="wrap"><strong>{endpoint.url}</strong><small><code>{endpoint.id}</code></small></td>
          <td><Status value={endpoint.active ? "Active" : "Disabled"}/></td><td>{dateLabel(endpoint.createdAt)}</td>
          <td><button type="button" className="button button--secondary" disabled={Boolean(busy)} onClick={() => toggle(endpoint)}>{endpoint.active ? "Disable" : "Enable"}</button></td></tr>)}
      </Table>}
    </section>
    {selection && <ResourceNotice loading={detail.loading} error={detail.error}/>}
    {detail.data && <section className="panel detail">
      <div className="panel-header"><div><h2>Delivery details</h2><code>{detail.data.id}</code></div>
        <div className="actions"><Status value={detail.data.status}/><button className="button button--secondary" type="button" onClick={() => setSelection("")}>Close</button></div></div>
      <dl className="data-list">
        <div><dt>Event</dt><dd>{detail.data.eventType}</dd></div>
        <div><dt>Event ID</dt><dd><code>{detail.data.eventId}</code></dd></div>
        <div><dt>Endpoint</dt><dd>{detail.data.endpointUrl}</dd></div>
        <div><dt>Attempts</dt><dd>{detail.data.attempts}</dd></div>
        <div><dt>Last status</dt><dd>{detail.data.lastStatusCode ?? "—"}</dd></div>
        <div><dt>Last error</dt><dd>{detail.data.lastError ?? "—"}</dd></div>
        <div><dt>Delivered at</dt><dd>{dateLabel(detail.data.deliveredAt)}</dd></div>
        <div><dt>Next attempt</dt><dd>{dateLabel(detail.data.nextAttemptAt)}</dd></div>
      </dl>
      {detail.data.status !== "sending" && <div className="detail-actions">
        <button className="button" type="button" disabled={Boolean(busy)} onClick={() => resend(selection, detail.data?.status === "pending" ? "retry" : "replay")}>
          {detail.data.status === "pending" ? "Retry now" : "Replay delivery"}</button></div>}
      <h3>Attempt history</h3>
      <ResourceNotice empty={!detail.data.history.length ? "No delivery attempts recorded yet." : undefined}/>
      {Boolean(detail.data.history.length) && <Table label="Webhook attempt history" headers={["Attempt", "Started", "Finished", "HTTP status", "Outcome"]}>
        {detail.data.history.map(attempt => <tr key={attempt.attemptNumber}><td>{attempt.attemptNumber}</td><td>{dateLabel(attempt.startedAt)}</td>
          <td>{dateLabel(attempt.finishedAt)}</td><td>{attempt.httpStatus ?? "—"}</td><td>{attempt.outcome ?? "In progress"}</td></tr>)}
      </Table>}
    </section>}
    <section className="panel"><div className="panel-header"><div><h2>Recent deliveries</h2><p>Events are signed and delivered at least once. Failed attempts retry with increasing delays.</p></div>
      <label>Status<select value={status} onChange={event => { setStatus(event.target.value); setOffset(0); }}><option value="">All statuses</option>
        {deliveryStates.map(state => <option key={state} value={state}>{state.replaceAll("_", " ")}</option>)}</select></label></div>
      <ResourceNotice loading={deliveries.loading} error={deliveries.error} empty={deliveries.data?.deliveries.length === 0 ? "No deliveries match this status." : undefined}/>
      {Boolean(deliveries.data?.deliveries.length) && <Table label="Webhook deliveries" headers={["Event", "Destination", "Status", "Attempts", "Updated"]}>
        {deliveries.data?.deliveries.map(item => <tr key={item.id}>
          <td><button className="text-button" type="button" onClick={() => setSelection(item.id)}>{item.eventType}</button><small><code>{item.eventId}</code></small></td>
          <td className="wrap">{item.endpointUrl}</td><td><Status value={item.status}/></td><td>{item.attempts}</td><td>{dateLabel(item.updatedAt)}</td>
        </tr>)}
      </Table>}
      {deliveries.data && <Pagination total={deliveries.data.total} offset={offset} pageSize={pageSize} visible={deliveries.data.deliveries.length} onChange={setOffset}/>}
    </section>
  </>;
}

interface Credential { id: string; label: string; scope: string; createdAt: string; revokedAt: string | null; expiresAt: string | null }
interface CreatedCredential extends Credential { token: string }
const scopes = { "payments:read": "Payments — read only", "payments:write": "Payments — read and write" } as const;
type Scope = keyof typeof scopes;

export function Credentials() {
  const [label, setLabel] = useState("");
  const [scope, setScope] = useState<Scope>("payments:read");
  const [secret, setSecret] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const { data, loading, error: queryError } = useResource<{ credentials: Credential[] }>("/api/credentials", revision);

  async function mutate(id: string, action: () => Promise<void>) {
    setBusy(id);
    setError("");
    setNotice("");
    try {
      await action();
      setRevision(value => value + 1);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy("");
    }
  }
  function create(event: FormEvent) {
    event.preventDefault();
    void mutate("create", async () => {
      const result = await api<CreatedCredential>("/api/credentials", { method: "POST", body: JSON.stringify({ label: label.trim(), scope }) });
      setSecret(result.token);
      setLabel("");
      setNotice("API credential created.");
    });
  }
  function revoke(id: string) {
    void mutate(id, async () => {
      await api("/api/credentials/" + encodeURIComponent(id), { method: "DELETE" });
      setConfirmation("");
      setNotice("API credential revoked.");
    });
  }

  return <>
    <PageTitle eyebrow="Administration" title="API credentials" description="Issue and revoke scoped credentials for programmatic payment operations."/>
    <ResourceNotice error={error}/>
    {notice && <p role="status" className="notice">{notice}</p>}
    <section className="panel"><div className="panel-header"><div><h2>Create credential</h2><p>Select the scope required by the client.</p></div></div>
      <form className="inline-form filters" onSubmit={create}>
        <label>Label<input required maxLength={80} placeholder="e.g. Reconciliation exporter" value={label} readOnly={Boolean(busy)} onChange={event => setLabel(event.target.value)}/></label>
        <label>Scope<select value={scope} disabled={Boolean(busy)} onChange={event => setScope(event.target.value as Scope)}>
          {Object.entries(scopes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <button className="button" type="submit" disabled={Boolean(busy) || !label.trim()}>{busy === "create" ? "Creating…" : "Create credential"}</button>
      </form>
      {secret && <OneTimeSecret key={secret} label="API credential secret" value={secret} onDismiss={() => setSecret("")}/>}
    </section>
    <section className="panel"><div className="panel-header"><div><h2>Issued credentials</h2><p>Creation and revocation history for this merchant.</p></div>
      <button className="button button--secondary" type="button" onClick={() => setRevision(value => value + 1)}>Refresh</button></div>
      <ResourceNotice loading={loading} error={queryError} empty={data?.credentials.length === 0 ? "No API credentials have been issued." : undefined}/>
      {Boolean(data?.credentials.length) && <Table label="API credentials" headers={["Label", "Scope", "Status", "Created", "Actions"]}>
        {data?.credentials.map(item => <tr key={item.id}><td><strong>{item.label}</strong><small><code>{item.id}</code></small></td>
          <td>{scopes[item.scope as Scope] ?? item.scope}</td><td><Status value={item.revokedAt ? "Revoked" : "Active"}/>
            {item.revokedAt ? <small>{dateLabel(item.revokedAt)}</small> : item.expiresAt && <small>Expires {dateLabel(item.expiresAt)}</small>}</td><td>{dateLabel(item.createdAt)}</td>
          <td>{!item.revokedAt && (confirmation === item.id ? <div className="actions">
            <button className="button button--danger" type="button" disabled={Boolean(busy)} onClick={() => revoke(item.id)}>Confirm revoke</button>
            <button className="button button--quiet" type="button" disabled={Boolean(busy)} onClick={() => setConfirmation("")}>Cancel</button>
          </div> : <button className="button button--secondary" type="button" disabled={Boolean(busy)} onClick={() => setConfirmation(item.id)}>Revoke</button>)}</td>
        </tr>)}
      </Table>}
    </section>
  </>;
}

