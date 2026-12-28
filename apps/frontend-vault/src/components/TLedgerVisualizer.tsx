import React, { useState, useMemo } from "react";
import "./OpsDashboard.css";

export type AccountType = "ASSET" | "LIABILITY" | "REVENUE";

export interface JournalLine {
  id: string;
  code: string;
  accountName: string;
  type: AccountType;
  debitCents: number;
  creditCents: number;
}

const SCENARIOS = {
  STANDARD_PAYMENT: {
    name: "Charge $50.00",
    lines: [
      { id: "1", code: "1010", accountName: "Assets:GatewayEscrow", type: "ASSET" as const, debitCents: 5000, creditCents: 0 },
      { id: "2", code: "2010", accountName: "Liabilities:MerchantPayable", type: "LIABILITY" as const, debitCents: 0, creditCents: 4850 },
      { id: "3", code: "4010", accountName: "Revenue:PlatformFees", type: "REVENUE" as const, debitCents: 0, creditCents: 150 },
    ],
  },
  PARTIAL_REFUND: {
    name: "Refund $20.00",
    lines: [
      { id: "1", code: "2010", accountName: "Liabilities:MerchantPayable", type: "LIABILITY" as const, debitCents: 2000, creditCents: 0 },
      { id: "2", code: "1010", accountName: "Assets:GatewayEscrow", type: "ASSET" as const, debitCents: 0, creditCents: 2000 },
    ],
  },
  MERCHANT_PAYOUT: {
    name: "Payout $100.00",
    lines: [
      { id: "1", code: "2010", accountName: "Liabilities:MerchantPayable", type: "LIABILITY" as const, debitCents: 10000, creditCents: 0 },
      { id: "2", code: "1000", accountName: "Assets:OperatingAccount", type: "ASSET" as const, debitCents: 0, creditCents: 10000 },
    ],
  },
};

export const TLedgerVisualizer: React.FC = () => {
  const [activeScenario, setActiveScenario] = useState<keyof typeof SCENARIOS>("STANDARD_PAYMENT");
  const [lines, setLines] = useState<JournalLine[]>(SCENARIOS.STANDARD_PAYMENT.lines);

  const { totalDebits, totalCredits, isBalanced, variance } = useMemo(() => {
    const dr = lines.reduce((acc, l) => acc + l.debitCents, 0);
    const cr = lines.reduce((acc, l) => acc + l.creditCents, 0);
    return {
      totalDebits: dr,
      totalCredits: cr,
      isBalanced: dr === cr && dr > 0,
      variance: dr - cr,
    };
  }, [lines]);

  const accountBalances = useMemo(() => {
    const map: Record<string, { type: AccountType; balance: number }> = {};
    lines.forEach((l) => {
      if (!map[l.accountName]) {
        map[l.accountName] = { type: l.type, balance: 0 };
      }
      const net = l.type === "ASSET" ? l.debitCents - l.creditCents : l.creditCents - l.debitCents;
      map[l.accountName].balance += net;
    });
    return map;
  }, [lines]);

  const fmt = (cents: number) => `$${(cents / 100).toFixed(2)}`;

  const handleAmountChange = (id: string, side: "debit" | "credit", valStr: string) => {
    const parsed = Math.max(0, Math.round(parseFloat(valStr || "0") * 100));
    setLines((prev) =>
      prev.map((l) => {
        if (l.id !== id) return l;
        return side === "debit"
          ? { ...l, debitCents: parsed, creditCents: 0 }
          : { ...l, creditCents: parsed, debitCents: 0 };
      })
    );
  };

  return (
    <div style={{ marginBottom: 24 }}>
      <p className="demo-notice">Educational examples — editable demonstration data, not persisted ledger balances.</p>
      <div className="account-strip">
        {Object.entries(accountBalances).map(([name, item]) => (
          <div key={name} className="account-strip-item">
            <div className="account-strip-header">
              <span>{name}</span>
              <span>{item.type}</span>
            </div>
            <div className="account-strip-balance">{fmt(item.balance)}</div>
          </div>
        ))}
      </div>

      {/* Structured Ledger Surface */}
      <div className="ledger-surface">
        <div className="ledger-surface-toolbar">
          <div className="surface-title">
            <span>Journal Entry Validation</span>
          </div>

          <div className="segmented-control">
            {(Object.keys(SCENARIOS) as Array<keyof typeof SCENARIOS>).map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => {
                  setActiveScenario(key);
                  setLines(SCENARIOS[key].lines);
                }}
                className={`segment-btn ${activeScenario === key ? "active" : ""}`}
              >
                {SCENARIOS[key].name}
              </button>
            ))}
          </div>
        </div>

        <table className="ledger-table">
          <thead>
            <tr>
              <th style={{ width: 80 }}>Code</th>
              <th>Account Title</th>
              <th style={{ width: 100 }}>Type</th>
              <th className="ledger-input-cell">Debit (USD)</th>
              <th className="ledger-input-cell">Credit (USD)</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id}>
                <td style={{ color: "#64748b" }}>{l.code}</td>
                <td style={{ fontWeight: 500, color: "#f8fafc" }}>{l.accountName}</td>
                <td style={{ color: "#94a3b8" }}>{l.type}</td>
                <td className="ledger-input-cell">
                  <input
                    type="number"
                    step="0.01"
                    value={l.debitCents > 0 ? (l.debitCents / 100).toFixed(2) : ""}
                    placeholder="0.00"
                    onChange={(e) => handleAmountChange(l.id, "debit", e.target.value)}
                    className="ledger-input"
                  />
                </td>
                <td className="ledger-input-cell">
                  <input
                    type="number"
                    step="0.01"
                    value={l.creditCents > 0 ? (l.creditCents / 100).toFixed(2) : ""}
                    placeholder="0.00"
                    onChange={(e) => handleAmountChange(l.id, "credit", e.target.value)}
                    className="ledger-input"
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {/* Balancing Invariant Footer */}
        <div className="ledger-footer">
          <div className={`invariant-status ${isBalanced ? "valid" : "invalid"}`}>
            <span>●</span>
            <span>
              {isBalanced ? "Zero-Sum Balanced (Σ Δ = 0)" : `Imbalance Detected (${fmt(variance)})`}
            </span>
          </div>

          <div className="totals-group">
            <div>
              Debits: <strong>{fmt(totalDebits)}</strong>
            </div>
            <div>
              Credits: <strong>{fmt(totalCredits)}</strong>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};