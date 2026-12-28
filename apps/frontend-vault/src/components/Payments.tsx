import { useState, type FormEvent } from "react";
import { query, type Payment } from "../api";
import { PageTitle, Pagination, ResourceNotice, Status, Table } from "../dashboard";
import { currencies, dateLabel, money, numberFormat, statusName, useResource } from "../resources";
import { Analytics } from "./Analytics";
import { CardForm, CreatePayment } from "./CardForm";

const paymentStates = ["RequiresPaymentMethod", "Processing", "RequiresAction", "Authorized", "Captured", "PartiallyRefunded", "Refunded", "Cancelled", "Failed"];
const pageSize = 20;

interface OverviewData {
  paymentsByStatus: { status: string; count: number }[];
  volumeByCurrency: { currency: string; amount: string; captured: string; refunded: string }[];
  recentPayments: Payment[];
  ledgerEntryCount: number;
}

function PaymentRows({ payments, onPayment }: { payments: Payment[]; onPayment: (id: string) => void }) {
  return <Table headers={["Payment intent", "Status", "Amount", "Gateway", "Updated"]} label="Payments">
    {payments.map(payment => <tr key={payment.id}>
      <td><button className="text-button mono" type="button" onClick={() => onPayment(payment.id)}>{payment.id}</button></td>
      <td><Status value={payment.status}/></td><td className="amount">{money(payment.amount, payment.currency)}</td>
      <td>{payment.acquirerId ?? "—"}</td>
      <td>{dateLabel(payment.updatedAt ?? payment.capturedAt ?? payment.authorizedAt ?? payment.createdAt)}</td>
    </tr>)}
  </Table>;
}

export function Overview({ onPayment, onAll }: { onPayment: (id: string) => void; onAll: () => void }) {
  const [revision, setRevision] = useState(0);
  const { data, loading, error } = useResource<OverviewData>("/api/operations/overview", revision);
  const total = data?.paymentsByStatus.reduce((sum, item) => sum + Number(item.count), 0);
  const currenciesWithCaptures = data?.volumeByCurrency.filter(item => BigInt(item.captured) > 0n) ?? [];
  const byStatus = (name: string) => data?.paymentsByStatus.find(item => statusName(item.status) === name)?.count ?? 0;

  return <>
    <PageTitle eyebrow="Operations" title="Overview" description="Activity across your payment operations."
      action={<button type="button" className="button button--secondary" onClick={() => setRevision(value => value + 1)}>Refresh</button>}/>
    <ResourceNotice loading={loading} error={error}/>
    {data && <>
      <div className="stat-grid">
        <div className="stat"><p>Payment intents</p><strong>{numberFormat.format(total ?? 0)}</strong></div>
        <div className="stat"><p>Awaiting capture</p><strong>{numberFormat.format(byStatus("Authorized"))}</strong></div>
        <div className="stat"><p>Captured</p><strong>{numberFormat.format(byStatus("Captured") + byStatus("Partially refunded") + byStatus("Refunded"))}</strong></div>
        <div className="stat"><p>Journal postings</p><strong>{numberFormat.format(data.ledgerEntryCount)}</strong></div>
      </div>
      <Analytics revision={revision}/>
      <div className="overview-grid">
        <section className="panel"><div className="panel-header"><div><h2>Payments by status</h2><p>Current state of payment intents.</p></div></div>
          <ResourceNotice empty={!total ? "No payment intents yet." : undefined}/>
          {Boolean(total) && <div className="status-bars">{data.paymentsByStatus.map(item => <div key={item.status}>
            <div><span>{statusName(item.status)}</span><strong>{numberFormat.format(item.count)}</strong></div>
            <progress aria-label={statusName(item.status)} value={item.count} max={total}/>
          </div>)}</div>}
        </section>
        <section className="panel"><div className="panel-header"><div><h2>Captured volume</h2><p>Gross capture amounts grouped by currency.</p></div></div>
          <ResourceNotice empty={!currenciesWithCaptures.length ? "No captures recorded." : undefined}/>
          <div className="volume-list">{currenciesWithCaptures.map(item => <div key={item.currency}>
            <span className="currency-mark">{item.currency}</span><div className="volume-values"><strong>{money(item.captured, item.currency)}</strong><small>{money(item.refunded, item.currency)} refunded</small></div>
          </div>)}</div>
        </section>
      </div>
      <section className="panel"><div className="panel-header"><div><h2>Recent payments</h2><p>Most recently created payment intents.</p></div>
        <button type="button" className="button button--secondary" onClick={onAll}>View all payments</button></div>
        {data.recentPayments.length ? <PaymentRows payments={data.recentPayments} onPayment={onPayment}/> : <ResourceNotice empty="No payments to display."/>}
      </section>
    </>}
  </>;
}

export function PaymentBoard({ selection, onSelect, onLedger }: {
  selection: string; onSelect: (id: string) => void; onLedger: (id: string) => void;
}) {
  const [searchEntry, setSearchEntry] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [currency, setCurrency] = useState("");
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [creating, setCreating] = useState(false);
  const list = useResource<{ payments: Payment[]; total?: number }>(query("/api/payment-intents", { search, status, currency, limit: pageSize, offset }), revision);
  const detail = useResource<Payment>(selection ? "/api/v1/payment-intents/" + encodeURIComponent(selection) : null, revision);
  const [activeDetail, setActiveDetail] = useState<Payment | null>(null);
  const payment = detail.data ?? (detail.loading && activeDetail?.id === selection ? activeDetail : null);
  const refresh = () => setRevision(value => value + 1);
  function submit(event: FormEvent) {
    event.preventDefault();
    setSearch(searchEntry.trim());
    setOffset(0);
  }

  return <>
    <PageTitle eyebrow="Operations" title="Payments" description="Search, inspect, and operate simulated payments."
      action={<button type="button" className="button" onClick={() => setCreating(true)}>New payment</button>}/>
    {creating && <CreatePayment onClose={() => setCreating(false)} onCreated={created => {
      setCreating(false); setActiveDetail(created); onSelect(created.id); refresh();
    }}/>}
    {selection && <>
      <ResourceNotice loading={detail.loading && !payment} error={detail.error}/>
      {payment && <CardForm key={selection} payment={payment} revision={revision} onClose={() => onSelect("")} onLedger={() => onLedger(selection)}
        onPaymentComplete={result => {
          setActiveDetail({ ...payment, status: result?.status ?? payment.status, refundedAmount: result?.refundedAmount ?? payment.refundedAmount });
          refresh();
        }}/>}
    </>}
    <section className="panel">
      <div className="panel-header"><div><h2>Payment activity</h2><p>Payment records for this merchant.</p></div>
        <button type="button" className="button button--secondary" onClick={refresh}>Refresh</button></div>
      <form className="inline-form filters" onSubmit={submit}>
        <label>Search payments<input type="search" maxLength={80} value={searchEntry} placeholder="Payment or gateway ID" onChange={event => setSearchEntry(event.target.value)}/></label>
        <label>Status<select value={status} onChange={event => { setStatus(event.target.value); setOffset(0); }}>
          <option value="">All statuses</option>{paymentStates.map(value => <option key={value} value={value}>{statusName(value)}</option>)}
        </select></label>
        <label>Currency<select value={currency} onChange={event => { setCurrency(event.target.value); setOffset(0); }}>
          <option value="">All currencies</option>{currencies.map(code => <option key={code}>{code}</option>)}
        </select></label>
        <button type="submit" className="button button--secondary">Search</button>
      </form>
      <ResourceNotice loading={list.loading} error={list.error} empty={list.data?.payments.length === 0 ? "No payments match these filters." : undefined}/>
      {Boolean(list.data?.payments.length) && <PaymentRows payments={list.data?.payments ?? []} onPayment={id => { setActiveDetail(null); onSelect(id); }}/>}
      {list.data && <Pagination offset={offset} pageSize={pageSize} visible={list.data.payments.length} total={list.data.total} onChange={setOffset}/>}
    </section>
  </>;
}


