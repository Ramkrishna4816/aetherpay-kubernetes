import { useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { api, errorMessage, query } from "../api";
import { PageTitle, Pagination, ResourceNotice, Status, Table } from "../dashboard";
import { currencies, dateLabel, money, useResource } from "../resources";
import { parseSettlementCsv, settlementCsvHeader, type SettlementRecord } from "../settlementCsv";

interface LedgerEntry {
  id: string;
  transactionId: string;
  paymentIntentId: string;
  description: string;
  postedAt: string;
  currency: string;
  accountId: string;
  direction: string;
  amount: string;
}
const pageSize = 20;

interface Balance { currency: string; account: string; accountType: string; debits: string; credits: string; balance: string }
function Balances({ revision }: { revision: number }) {
  const { data, loading, error } = useResource<{ balances: Balance[] }>("/api/ledger/balances", revision);
  const integrity = useResource<{ status: string; issueCount: number; transactionCount: number }>("/api/v1/reconciliation/ledger-integrity", revision);
  return <section className="panel"><div className="panel-header"><div><h2>Balances by currency</h2><p>Derived from every posting. Currencies are never combined or converted.</p></div>
    {integrity.data && <div className="actions"><Status value={integrity.data.status}/>
      <span className="muted">{integrity.data.issueCount ? `${integrity.data.issueCount} journal issues` : `${integrity.data.transactionCount} journals balanced`}</span></div>}</div>
    <ResourceNotice loading={loading} error={error ?? integrity.error} empty={data?.balances.length === 0 ? "No balances yet. Capture a payment to create the first journal." : undefined}/>
    {Boolean(data?.balances.length) && <Table label="Balances by currency" headers={["Currency", "Account", "Type", "Debits", "Credits", "Balance"]}>
      {data?.balances.map(item => <tr key={item.currency + item.account}><td><span className="currency-mark">{item.currency}</span></td><td><code>{item.account}</code></td>
        <td>{item.accountType.charAt(0) + item.accountType.slice(1).toLowerCase()}</td><td className="amount">{money(item.debits, item.currency)}</td>
        <td className="amount">{money(item.credits, item.currency)}</td><td className="amount">{money(item.balance, item.currency)}</td></tr>)}
    </Table>}
  </section>;
}

export function LedgerExplorer({ selection, onPayment }: { selection: string; onPayment: (id: string) => void }) {
  const [paymentEntry, setPaymentEntry] = useState(selection);
  const [paymentIntentId, setPaymentIntentId] = useState(selection);
  const [currency, setCurrency] = useState("");
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const { data, loading, error } = useResource<{ entries: LedgerEntry[]; total?: number }>(
    query("/api/ledger", { paymentIntentId, currency, offset, limit: pageSize }), revision,
  );

  function submit(event: FormEvent) {
    event.preventDefault();
    setPaymentIntentId(paymentEntry.trim());
    setOffset(0);
  }

  return <>
    <PageTitle eyebrow="Operations" title="Ledger" description="Inspect database-backed journal postings by payment and currency."
      action={<button className="button button--secondary" type="button" onClick={() => setRevision(value => value + 1)}>Refresh</button>}/>
    <Balances revision={revision}/>
    <section className="panel">
      <div className="panel-header"><div><h2>Journal postings</h2><p>Debit and credit entries are shown in their recorded currency.</p></div></div>
      <form className="inline-form filters" onSubmit={submit}>
        <label>Payment intent<input type="search" maxLength={64} value={paymentEntry} onChange={event => setPaymentEntry(event.target.value)} placeholder="Enter payment ID"/></label>
        <label>Currency<select value={currency} onChange={event => { setCurrency(event.target.value); setOffset(0); }}>
          <option value="">All currencies</option>{currencies.map(code => <option key={code}>{code}</option>)}
        </select></label>
        <button type="submit" className="button button--secondary">Apply filters</button>
        {paymentIntentId && <button className="button button--quiet" type="button" onClick={() => onPayment(paymentIntentId)}>Open payment</button>}
      </form>
      <ResourceNotice loading={loading} error={error} empty={data?.entries.length === 0 ? "No postings match these filters." : undefined}/>
      {Boolean(data?.entries.length) && <Table label="Journal postings" headers={["Journal", "Payment", "Account", "Debit", "Credit", "Posted"]}>
        {data?.entries.map(entry => {
          const debit = ["DEBIT", "DR"].includes(entry.direction.toUpperCase());
          return <tr key={entry.id}>
            <td><code>{entry.transactionId}</code><small>{entry.description}</small></td>
            <td>{entry.paymentIntentId ? <button type="button" className="text-button mono" onClick={() => onPayment(entry.paymentIntentId)}>{entry.paymentIntentId}</button> : "—"}</td>
            <td><code>{entry.accountId}</code></td>
            <td className="amount">{debit ? money(entry.amount, entry.currency) : "—"}</td>
            <td className="amount">{debit ? "—" : money(entry.amount, entry.currency)}</td><td>{dateLabel(entry.postedAt)}</td>
          </tr>;
        })}
      </Table>}
      {data && <Pagination total={data.total} offset={offset} pageSize={pageSize} visible={data.entries.length} onChange={setOffset}/>}
    </section>
  </>;
}

interface RunSummary {
  runId: string;
  currency?: string;
  createdAt?: string;
  processedCount: number;
  matchedCount: number;
  discrepancyCount: number;
  windowStart?: string | null;
  windowEnd?: string | null;
}
interface Discrepancy {
  intentId: string;
  reason: string;
  details: string;
  currency?: string;
  expectedCurrency?: string | null;
  actualCurrency?: string | null;
  expectedGross: string;
  actualGross: string;
  deltaGross: string;
  feeVariance: string;
}
interface Report extends RunSummary {
  totalSettledVolume: string;
  netVariance: string;
  discrepancies: Discrepancy[];
}

function ReportPanel({ report, onClose }: { report: Report; onClose: () => void }) {
  return <section className="panel detail">
    <div className="panel-header"><div><h2>Run {report.runId}</h2><p>{dateLabel(report.createdAt)}{report.currency && " · " + report.currency}</p></div>
      <button type="button" className="button button--secondary" onClick={onClose}>Close</button></div>
    <dl className="data-list">
      <div><dt>Processed</dt><dd>{report.processedCount}</dd></div>
      <div><dt>Matched</dt><dd>{report.matchedCount}</dd></div>
      <div><dt>Discrepancies</dt><dd>{report.discrepancyCount}</dd></div>
      {report.windowStart && report.windowEnd && <div><dt>Settlement period</dt><dd>{dateLabel(report.windowStart)} to {dateLabel(report.windowEnd)}</dd></div>}
      {report.currency && <>
        <div><dt>Settled volume</dt><dd>{money(report.totalSettledVolume, report.currency)}</dd></div>
        <div><dt>Net variance</dt><dd>{money(report.netVariance, report.currency)}</dd></div>
      </>}
    </dl>
    <ResourceNotice empty={!report.discrepancies.length ? "No discrepancies were found." : undefined}/>
    {Boolean(report.discrepancies.length) && <Table label="Reconciliation discrepancies" headers={["Payment", "Reason", "Expected gross", "Actual gross", "Gross variance", "Fee variance"]}>
      {report.discrepancies.map((item, index) => {
        const mismatch = item.reason === "CURRENCY_MISMATCH";
        const actualCurrency = item.actualCurrency ?? item.currency ?? report.currency;
        const expectedCurrency = item.expectedCurrency ?? (mismatch ? undefined : actualCurrency);
        const amount = (value: string, currency?: string) => currency ? money(value, currency) : value + " minor units";
        return <tr key={item.intentId + index}><td><code>{item.intentId}</code></td><td>{item.reason.replaceAll("_", " ")}<small>{item.details}</small></td>
          <td>{amount(item.expectedGross, expectedCurrency)}</td><td>{amount(item.actualGross, actualCurrency)}</td>
          <td>{mismatch ? "—" : amount(item.deltaGross, actualCurrency)}</td><td>{mismatch ? "—" : amount(item.feeVariance, actualCurrency)}</td></tr>;
      })}
    </Table>}
  </section>;
}

export function Reconciliation() {
  const uploadRevision = useRef(0);
  const [staged, setStaged] = useState<SettlementRecord[]>([]);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Report | null>(null);
  const [runId, setRunId] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [feedCurrency, setFeedCurrency] = useState("USD");
  const history = useResource<{ runs: RunSummary[]; total?: number }>(
    query("/api/reconciliation/runs", { limit: pageSize, offset }), revision,
  );
  const detail = useResource<Report>(runId ? "/api/reconciliation/runs/" + encodeURIComponent(runId) : null, revision);
  const report = detail.data ?? (result?.runId === runId ? result : null);

  function downloadTemplate(timestamped: boolean) {
    const csv = new Blob([settlementCsvHeader(timestamped) + "\n"], { type: "text/csv" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(csv);
    link.download = timestamped ? "settlement-period-template.csv" : "settlement-template.csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  async function stage(event: ChangeEvent<HTMLInputElement>) {
    const revision = ++uploadRevision.current;
    const file = event.target.files?.[0];
    setStaged([]);
    setError("");
    setStart("");
    setEnd("");
    if (!file) return;
    try {
      if (file.size > 320_000) throw new Error("CSV exceeds 320 KB.");
      const rows = parseSettlementCsv(await file.text());
      if (new Set(rows.map(row => row.currency)).size > 1) throw new Error("Use one currency per settlement batch.");
      if (revision === uploadRevision.current) setStaged(rows);
    } catch (error) {
      if (revision === uploadRevision.current) setError(errorMessage(error));
    }
  }

  async function loadFeed() {
    const revision = ++uploadRevision.current;
    setStaged([]);
    setStart("");
    setEnd("");
    setError("");
    try {
      const { settlementRecords } = await api<{ settlementRecords: SettlementRecord[] }>(query("/api/reconciliation/sample", { currency: feedCurrency }));
      if (revision !== uploadRevision.current) return;
      setStaged(settlementRecords);
      if (!settlementRecords.length) setError(`There are no ${feedCurrency} captures to build a feed from.`);
    } catch (error) {
      if (revision === uploadRevision.current) setError(errorMessage(error));
    }
  }

  async function reconcile(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const window = start && end ? { start: new Date(start).toISOString(), end: new Date(end).toISOString() } : undefined;
      const report = await api<Report>("/api/v1/reconciliation/run", { method: "POST", body: JSON.stringify({ settlementRecords: staged, window }) });
      setResult({ ...report, currency: report.currency ?? staged[0]?.currency });
      setRunId(report.runId);
      setOffset(0);
      setRevision(value => value + 1);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <PageTitle eyebrow="Operations" title="Reconciliation" description="Compare a clearing file with captured payments and inspect recorded discrepancies."
      action={<div className="actions">
        <button className="button button--secondary" type="button" onClick={() => downloadTemplate(false)}>Download CSV template</button>
        <button className="button button--secondary" type="button" onClick={() => downloadTemplate(true)}>Download period template</button>
      </div>}/>
    <section className="panel"><div className="panel-header"><div><h2>New reconciliation run</h2><p>Upload a CSV with integer minor units and a single currency. The period template also accepts UTC settlement timestamps.</p></div></div>
      <div className="inline-form filters">
        <label>Simulated feed currency<select value={feedCurrency} disabled={busy} onChange={event => setFeedCurrency(event.target.value)}>
          {currencies.map(code => <option key={code}>{code}</option>)}</select></label>
        <button type="button" className="button button--secondary" disabled={busy} onClick={() => void loadFeed()}>Load simulated feed</button>
        <small className="muted">Built from your own captures, with one deliberate fee error.</small>
      </div>
      <form className="inline-form filters" onSubmit={reconcile}>
        <label>Settlement CSV<input type="file" accept=".csv,text/csv" disabled={busy} onChange={event => void stage(event)}/></label>
        {staged[0]?.settledAt && <>
          <label>Period start (local time)<input type="datetime-local" required={Boolean(end)} readOnly={busy} value={start} onChange={event => setStart(event.target.value)}/></label>
          <label>Period end (local time)<input type="datetime-local" required={Boolean(start)} readOnly={busy} value={end} onChange={event => setEnd(event.target.value)}/></label>
        </>}
        <button type="submit" className="button" disabled={!staged.length || busy}>{busy ? "Reconciling…" : "Run reconciliation"}</button>
      </form>
      <ResourceNotice error={error}/>
      {Boolean(staged.length) && <details className="table-preview">
        <summary>Review {staged.length} staged {staged.length === 1 ? "record" : "records"}</summary>
        <Table label="Staged settlement records" headers={["Acquirer transaction", "Payment", "Gross", "Fee"]}>
          {staged.map((item, index) => <tr key={item.acquirerTxId + index}><td><code>{item.acquirerTxId}</code></td><td><code>{item.intentId}</code></td>
            <td>{money(item.grossAmount, item.currency)}</td><td>{money(item.feeAmount, item.currency)}</td></tr>)}
        </Table>
      </details>}
    </section>
    <ResourceNotice loading={detail.loading && !report} error={detail.error && !report ? detail.error : undefined}/>
    {report && <ReportPanel report={report} onClose={() => setRunId("")}/>}
    <section className="panel"><div className="panel-header"><div><h2>Run history</h2><p>Reports saved for this merchant.</p></div>
      <button type="button" className="button button--secondary" onClick={() => setRevision(value => value + 1)}>Refresh</button></div>
      <ResourceNotice loading={history.loading} error={history.error} empty={history.data?.runs.length === 0 ? "No reconciliation runs yet." : undefined}/>
      {Boolean(history.data?.runs.length) && <Table label="Reconciliation history" headers={["Run", "Currency", "Matched", "Discrepancies", "Created"]}>
        {history.data?.runs.map(run => <tr key={run.runId}><td><button className="text-button mono" type="button" onClick={() => setRunId(run.runId)}>{run.runId}</button></td>
          <td>{run.currency ?? "—"}</td><td>{run.matchedCount}</td><td>{run.discrepancyCount}</td><td>{dateLabel(run.createdAt)}</td></tr>)}
      </Table>}
      {history.data && <Pagination total={history.data.total} offset={offset} pageSize={pageSize} visible={history.data.runs.length} onChange={setOffset}/>}
    </section>
  </>;
}


