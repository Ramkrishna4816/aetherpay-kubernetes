export interface AcquirerSettlementRecord {
  readonly acquirerTxId: string;
  readonly intentId: string;
  readonly grossAmount: bigint;
  readonly feeAmount: bigint;
  readonly currency: string;
  readonly settledAt: Date;
}

export interface InternalLedgerSummary {
  readonly intentId: string;
  readonly transactionId: string;
  readonly gatewayTransactionId?: string;
  readonly grossSettled: bigint;
  readonly feeRetained: bigint;
  readonly currency?: string;
}

export type DiscrepancyReason =
  | "AMOUNT_MISMATCH"
  | "TRANSACTION_ID_MISMATCH"
  | "FEE_VARIANCE"
  | "UNMATCHED_GATEWAY"
  | "UNMATCHED_INTERNAL"
  | "DUPLICATE_GATEWAY"
  | "DUPLICATE_INTERNAL"
  | "CURRENCY_MISMATCH";

export interface ReconciliationDiscrepancy {
  readonly intentId: string;
  readonly reason: DiscrepancyReason;
  readonly expectedGross: bigint;
  readonly actualGross: bigint;
  readonly deltaGross: bigint;
  readonly feeVariance: bigint;
  readonly details: string;
  readonly currency?: string;
}

export interface ReconciliationReport {
  readonly runId: string;
  readonly processedCount: number;
  readonly matchedCount: number;
  readonly discrepancyCount: number;
  readonly totalSettledVolume: bigint;
  readonly netVariance: bigint;
  readonly discrepancies: readonly ReconciliationDiscrepancy[];
}

/** Pure reconciliation engine. It never mutates financial records; it only reports differences. */
export const matchSettlements = (params: {
  runId: string;
  acquirerRecords: readonly AcquirerSettlementRecord[];
  internalRecords: readonly InternalLedgerSummary[];
}): ReconciliationReport => {
  const { runId, acquirerRecords, internalRecords } = params;
  const discrepancies: ReconciliationDiscrepancy[] = [];
  let matchedCount = 0;
  let totalSettledVolume = 0n;
  let netVariance = 0n;

  const acquirerByIntent = new Map<string, AcquirerSettlementRecord[]>();
  for (const record of acquirerRecords) {
    totalSettledVolume += record.grossAmount;
    const list = acquirerByIntent.get(record.intentId) ?? [];
    list.push(record);
    acquirerByIntent.set(record.intentId, list);
  }

  const internalByIntent = new Map<string, InternalLedgerSummary[]>();
  for (const record of internalRecords) {
    const list = internalByIntent.get(record.intentId) ?? [];
    list.push(record);
    internalByIntent.set(record.intentId, list);
  }

  for (const [intentId, records] of acquirerByIntent) {
    const ledgers = internalByIntent.get(intentId) ?? [];
    if (records.length > 1) {
      const first = records[0]!;
      const comparable = ledgers.filter((ledger) => !ledger.currency || ledger.currency === first.currency);
      const actual = records.reduce((sum, record) => sum + record.grossAmount, 0n);
      const expected = comparable.reduce((sum, record) => sum + record.grossSettled, 0n);
      const fees = records.reduce((sum, record) => sum + record.feeAmount, 0n)
        - comparable.reduce((sum, record) => sum + record.feeRetained, 0n);
      discrepancies.push({
        intentId, reason: "DUPLICATE_GATEWAY", expectedGross: expected,
        actualGross: actual, deltaGross: actual - expected, feeVariance: fees,
        currency: first.currency,
        details: `Acquirer feed contains ${records.length} settlement records for the same payment intent.`,
      });
      netVariance += actual - expected;
      continue;
    }

    const acquirer = records[0]!;
    if (ledgers.length === 0) {
      discrepancies.push({
        intentId, reason: "UNMATCHED_GATEWAY", expectedGross: 0n, actualGross: acquirer.grossAmount,
        deltaGross: acquirer.grossAmount, feeVariance: acquirer.feeAmount, currency: acquirer.currency,
        details: `Gateway settled ${acquirer.grossAmount}, but no matching internal capture ledger transaction exists.`,
      });
      netVariance += acquirer.grossAmount;
      continue;
    }
    if (ledgers.length > 1) {
      const comparable = ledgers.filter((ledger) => !ledger.currency || ledger.currency === acquirer.currency);
      const expected = comparable.reduce((sum, ledger) => sum + ledger.grossSettled, 0n);
      const delta = acquirer.grossAmount - expected;
      discrepancies.push({
        intentId, reason: "DUPLICATE_INTERNAL", expectedGross: expected,
        actualGross: acquirer.grossAmount, deltaGross: delta,
        feeVariance: acquirer.feeAmount - comparable.reduce((sum, ledger) => sum + ledger.feeRetained, 0n), currency: acquirer.currency,
        details: `Multiple internal capture transactions exist for the same payment intent.`,
      });
      netVariance += delta;
      continue;
    }

    const ledger = ledgers[0]!;
    if (ledger.currency && ledger.currency !== acquirer.currency) {
      discrepancies.push({
        intentId, reason: "CURRENCY_MISMATCH", expectedGross: ledger.grossSettled, actualGross: acquirer.grossAmount,
        deltaGross: 0n, feeVariance: 0n,
        currency: acquirer.currency, details: `Currency mismatch: internal=${ledger.currency}, acquirer=${acquirer.currency}.`,
      });
      continue;
    }

    const grossDelta = acquirer.grossAmount - ledger.grossSettled;
    const feeDelta = acquirer.feeAmount - ledger.feeRetained;
    if (ledger.gatewayTransactionId && ledger.gatewayTransactionId !== acquirer.acquirerTxId) {
      discrepancies.push({ intentId, reason: "TRANSACTION_ID_MISMATCH", expectedGross: ledger.grossSettled, actualGross: acquirer.grossAmount,
        deltaGross: grossDelta, feeVariance: feeDelta, currency: acquirer.currency,
        details: `Payment gateway transaction ${ledger.gatewayTransactionId} differs from settlement transaction ${acquirer.acquirerTxId}.` });
      netVariance += grossDelta;
    } else if (grossDelta !== 0n) {
      discrepancies.push({ intentId, reason: "AMOUNT_MISMATCH", expectedGross: ledger.grossSettled, actualGross: acquirer.grossAmount,
        deltaGross: grossDelta, feeVariance: feeDelta, currency: acquirer.currency,
        details: `Gross mismatch: Ledger expected ${ledger.grossSettled}, Gateway cleared ${acquirer.grossAmount}.` });
      netVariance += grossDelta;
    } else if (feeDelta !== 0n) {
      discrepancies.push({ intentId, reason: "FEE_VARIANCE", expectedGross: ledger.grossSettled, actualGross: acquirer.grossAmount,
        deltaGross: 0n, feeVariance: feeDelta, currency: acquirer.currency,
        details: `Fee discrepancy: internal expected ${ledger.feeRetained}, Acquirer charged ${acquirer.feeAmount}.` });
    } else {
      matchedCount++;
    }
  }

  for (const [intentId, records] of internalByIntent) {
    if (!acquirerByIntent.has(intentId)) {
      if (records.length > 1) {
        const missingGross = records.reduce((sum, record) => sum + record.grossSettled, 0n);
        discrepancies.push({ intentId, reason: "DUPLICATE_INTERNAL", expectedGross: records.reduce((s, r) => s + r.grossSettled, 0n),
          actualGross: 0n, deltaGross: -missingGross, feeVariance: -records.reduce((s, r) => s + r.feeRetained, 0n),
          details: `Multiple internal capture transactions exist and none appears in the acquirer settlement feed.` });
        netVariance -= missingGross;
        continue;
      }
      const ledger = records[0]!;
      const discrepancy: ReconciliationDiscrepancy = {
        intentId, reason: "UNMATCHED_INTERNAL", expectedGross: ledger.grossSettled, actualGross: 0n,
        deltaGross: -ledger.grossSettled, feeVariance: -ledger.feeRetained,
        details: `Internal capture ${ledger.transactionId} is missing from the gateway settlement feed.`,
        ...(ledger.currency !== undefined ? { currency: ledger.currency } : {}),
      };
      discrepancies.push(discrepancy);
      netVariance -= ledger.grossSettled;
    }
  }

  return { runId, processedCount: acquirerRecords.length + internalRecords.length, matchedCount, discrepancyCount: discrepancies.length,
    totalSettledVolume, netVariance, discrepancies };
};
