export interface SettlementRecord { acquirerTxId: string; intentId: string; grossAmount: string; feeAmount: string; currency: string; settledAt?: string }
const header = "acquirer_tx_id,intent_id,gross_amount,fee_amount,currency";
export const settlementCsvHeader = (timestamped: boolean) => timestamped ? header + ",settled_at" : header;

export function parseSettlementCsv(text: string): SettlementRecord[] {
  const rows = text.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  const actualHeader = rows.shift();
  const timestamped = actualHeader === settlementCsvHeader(true);
  if (actualHeader !== settlementCsvHeader(timestamped)) throw new Error("CSV header must match a downloadable template. Amounts use integer minor units.");
  if (rows.length < 1 || rows.length > 1000) throw new Error("Upload between 1 and 1000 records.");
  return rows.map((line, index) => {
    const cells = line.split(",").map(v => v.trim());
    const [acquirerTxId, intentId, grossAmount, feeAmount, currency, settledAt] = cells;
    if (cells.length !== (timestamped ? 6 : 5) ||
        !/^[A-Za-z0-9_-]{1,160}$/.test(acquirerTxId) || !/^[A-Za-z0-9_-]{1,64}$/.test(intentId) ||
        !/^[1-9][0-9]{0,19}$/.test(grossAmount) || !/^(0|[1-9][0-9]{0,19})$/.test(feeAmount) ||
        !["USD", "EUR", "GBP", "INR"].includes(currency)) {
      throw new Error(`Invalid CSV row ${index + 2}. Use plain IDs and integer minor units.`);
    }
    if (timestamped) {
      const date = new Date(settledAt);
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(settledAt)
          || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== settledAt.slice(0, 19)) {
        throw new Error(`Invalid UTC settlement timestamp in CSV row ${index + 2}.`);
      }
    }
    return { acquirerTxId, intentId, grossAmount, feeAmount, currency, ...(timestamped ? { settledAt } : {}) };
  });
}
