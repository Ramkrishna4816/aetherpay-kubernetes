import { useState } from "react";
import { query } from "../api";
import { ResourceNotice, Table } from "../dashboard";
import { currencies, money, numberFormat, useResource } from "../resources";

interface AnalyticsData {
  currency: string;
  days: number;
  daily: { date: string; created: number; succeeded: number; failed: number; captured: string }[];
  outcomes: { authorized: number; declined: number; captured: number; refunded: number };
  gateways: { gateway: string | null; attempts: number; errors: number; averageMs: number }[];
}

const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const dayLabel = (date: string) => dayFormat.format(new Date(date + "T00:00:00Z"));
const percent = (part: number, whole: number) => whole ? (part / whole * 100).toFixed(1) + "%" : "—";

interface Bar { date: string; value: number; label: string; note?: string }

function DailyBars({ title, summary, bars }: { title: string; summary: string; bars: Bar[] }) {
  const [active, setActive] = useState<number | null>(null);
  const peak = Math.max(...bars.map(bar => bar.value), 0);
  const peakBar = bars.find(bar => bar.value === peak);
  const shown = active === null ? undefined : bars[active];
  return <figure className="daily-chart">
    <figcaption><strong>{title}</strong>
      <span>{shown ? <><b>{dayLabel(shown.date)}</b> {shown.label}{shown.note && ` · ${shown.note}`}</> : summary}</span></figcaption>
    <p className="chart-peak" aria-hidden="true">{peakBar && peak > 0 ? `Peak ${peakBar.label}` : "No activity"}</p>
    <div className="chart-plot" role="img" aria-label={`${title} by day. ${summary} The daily figures table lists every value.`} onPointerLeave={() => setActive(null)}>
      {bars.map((bar, index) => <div key={bar.date} className={index === active ? "chart-column chart-column--active" : "chart-column"}
        onPointerEnter={() => setActive(index)} onPointerDown={() => setActive(index)}>
        {bar.value > 0 && <span style={{ height: `${Math.max(2, bar.value / peak * 100)}%` }}/>}
      </div>)}
    </div>
    <div className="chart-axis" aria-hidden="true"><span>{dayLabel(bars[0].date)}</span><span>{dayLabel(bars[bars.length - 1].date)}</span></div>
  </figure>;
}

export function Analytics({ revision }: { revision: number }) {
  const [currency, setCurrency] = useState("USD");
  const [days, setDays] = useState("14");
  const { data, loading, error } = useResource<AnalyticsData>(query("/api/operations/analytics", { currency, days }), revision);
  const created = data?.daily.reduce((sum, day) => sum + day.created, 0) ?? 0;
  const captured = data?.daily.reduce((sum, day) => sum + BigInt(day.captured), 0n) ?? 0n;
  const rates = data?.outcomes;

  return <section className="panel" aria-labelledby="analytics-heading">
    <div className="panel-header"><div><h2 id="analytics-heading">Payment analytics</h2><p>Daily totals in UTC. Capture volume uses the selected currency; counts and rates cover every currency.</p></div>
      <div className="chart-filters">
        <label>Volume currency<select value={currency} onChange={event => setCurrency(event.target.value)}>{currencies.map(code => <option key={code}>{code}</option>)}</select></label>
        <label>Period<select value={days} onChange={event => setDays(event.target.value)}>
          {["7", "14", "30"].map(value => <option key={value} value={value}>Last {value} days</option>)}</select></label>
      </div></div>
    <ResourceNotice loading={loading} error={error}/>
    {data && rates && <>
      <dl className="data-list">
        <div><dt>Authorization rate</dt><dd>{percent(rates.authorized, rates.authorized + rates.declined)}</dd></div>
        <div><dt>Declined payments</dt><dd>{numberFormat.format(rates.declined)}</dd></div>
        <div><dt>Captured payments refunded</dt><dd>{percent(rates.refunded, rates.captured)}</dd></div>
      </dl>
      <div className="chart-grid">
        <DailyBars title="Captured volume" summary={`${money(captured.toString(), data.currency)} in ${data.days} days.`}
          bars={data.daily.map(day => ({ date: day.date, value: Number(day.captured), label: money(day.captured, data.currency) }))}/>
        <DailyBars title="Payments created" summary={`${numberFormat.format(created)} in ${data.days} days.`}
          bars={data.daily.map(day => ({ date: day.date, value: day.created, label: `${day.created} created`, note: `${day.succeeded} authorized, ${day.failed} declined` }))}/>
      </div>
      <details className="table-preview"><summary>Daily figures</summary>
        <Table label="Daily payment figures" headers={["Date", "Created", "Authorized", "Declined", "Captured volume"]}>
          {data.daily.map(day => <tr key={day.date}><td>{day.date}</td><td>{day.created}</td><td>{day.succeeded}</td><td>{day.failed}</td>
            <td className="amount">{money(day.captured, data.currency)}</td></tr>)}
        </Table>
      </details>
      <h3>Gateway performance</h3>
      <ResourceNotice empty={!data.gateways.length ? "No gateway attempts in this period." : undefined}/>
      {Boolean(data.gateways.length) && <Table label="Gateway performance" headers={["Simulated gateway", "Attempts", "Network errors", "Error rate", "Average latency"]}>
        {data.gateways.map(item => <tr key={item.gateway ?? "unknown"}><td><strong>{item.gateway ?? "Unknown"}</strong></td><td>{numberFormat.format(item.attempts)}</td>
          <td>{numberFormat.format(item.errors)}</td><td>{percent(item.errors, item.attempts)}</td><td>{item.averageMs} ms</td></tr>)}
      </Table>}
    </>}
  </section>;
}
