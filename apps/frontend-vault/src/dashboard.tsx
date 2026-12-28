import type { ReactNode } from "react";
import { statusName } from "./resources";

export function Status({ value }: { value: string }) {
  const name = statusName(value);
  const tone = ["Authorized", "Captured", "Delivered", "Healthy", "Ready", "Active", "Closed", "Ok", "Succeeded", "Connected"].includes(name)
    ? "positive"
    : ["Failed", "Degraded", "Unavailable", "Down", "Dead letter", "Dead", "Open", "Error"].includes(name)
      ? "negative" : "neutral";
  return <span className={`status status--${tone}`}>{name}</span>;
}

export function PageTitle({ eyebrow, title, description, action }: {
  eyebrow: string; title: string; description: string; action?: ReactNode;
}) {
  return <header className="page-title">
    <div><p className="eyebrow">{eyebrow}</p><h1>{title}</h1><p>{description}</p></div>
    {action}
  </header>;
}

export function ResourceNotice({ loading, error, empty }: { loading?: boolean; error?: string; empty?: string }) {
  if (loading) return <p role="status" className="notice">Loading…</p>;
  if (error) return <p role="alert" className="notice notice--error">{error}</p>;
  if (empty) return <p className="notice">{empty}</p>;
  return null;
}

export function Table({ headers, children, label }: {
  headers: string[]; children: ReactNode; label: string;
}) {
  return <div className="table-scroll" role="region" tabIndex={0} aria-label={label}>
    <table><thead><tr>{headers.map(name => <th key={name} scope="col">{name}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}

export function Pagination({ offset, pageSize, visible, total, onChange }: {
  offset: number; pageSize: number; visible: number; total?: number; onChange: (offset: number) => void;
}) {
  if (!offset && (total ?? visible) < pageSize) return null;
  const hasMore = total === undefined ? visible === pageSize : offset + visible < total;
  return <div className="pagination">
    <span>{visible ? `Showing ${offset + 1}–${offset + visible}` : "No records on this page"}{total !== undefined && ` of ${total}`}</span>
    <div className="actions">
      <button className="button button--secondary" type="button" disabled={!offset} onClick={() => onChange(offset - pageSize)}>Previous</button>
      <button className="button button--secondary" type="button" disabled={!hasMore} onClick={() => onChange(offset + pageSize)}>Next</button>
    </div>
  </div>;
}

