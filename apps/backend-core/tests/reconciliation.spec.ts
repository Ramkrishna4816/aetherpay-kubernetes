import { describe, it, expect } from "vitest";
import {
  matchSettlements,
  AcquirerSettlementRecord,
  InternalLedgerSummary,
} from "../src/reconciliation/engine.js";

describe("Day 12: Automated Settlement Reconciliation Engine", () => {
  it("reconciles cleanly when bank settlements match internal postings exactly", () => {
    const acquirerRecords: AcquirerSettlementRecord[] = [
      {
        acquirerTxId: "ch_stripe_001",
        intentId: "pi_clean_001",
        grossAmount: 5000n,
        feeAmount: 150n,
        currency: "USD",
        settledAt: new Date(),
      },
    ];

    const internalRecords: InternalLedgerSummary[] = [
      {
        intentId: "pi_clean_001",
        transactionId: "tx_clean_001",
        grossSettled: 5000n,
        feeRetained: 150n,
      },
    ];

    const report = matchSettlements({
      runId: "rec_run_01",
      acquirerRecords,
      internalRecords,
    });

    expect(report.matchedCount).toBe(1);
    expect(report.discrepancyCount).toBe(0);
    expect(report.netVariance).toBe(0n);
    expect(report.totalSettledVolume).toBe(5000n);
  });

  it("detects UNMATCHED_GATEWAY when funds appear at bank without local ledger records", () => {
    const acquirerRecords: AcquirerSettlementRecord[] = [
      {
        acquirerTxId: "ch_adyen_unknown",
        intentId: "pi_ghost_999",
        grossAmount: 12000n,
        feeAmount: 300n,
        currency: "USD",
        settledAt: new Date(),
      },
    ];

    const report = matchSettlements({
      runId: "rec_run_02",
      acquirerRecords,
      internalRecords: [],
    });

    expect(report.matchedCount).toBe(0);
    expect(report.discrepancyCount).toBe(1);
    expect(report.discrepancies[0].reason).toBe("UNMATCHED_GATEWAY");
    expect(report.discrepancies[0].deltaGross).toBe(12000n);
    expect(report.netVariance).toBe(12000n);
  });

  it("detects UNMATCHED_INTERNAL when internal ledger has a capture missing from bank reports", () => {
    const internalRecords: InternalLedgerSummary[] = [
      {
        intentId: "pi_missing_from_bank",
        transactionId: "tx_unsettled_55",
        grossSettled: 7500n,
        feeRetained: 225n,
      },
    ];

    const report = matchSettlements({
      runId: "rec_run_03",
      acquirerRecords: [],
      internalRecords,
    });

    expect(report.matchedCount).toBe(0);
    expect(report.discrepancyCount).toBe(1);
    expect(report.discrepancies[0].reason).toBe("UNMATCHED_INTERNAL");
    expect(report.discrepancies[0].deltaGross).toBe(-7500n);
    expect(report.netVariance).toBe(-7500n);
  });

  it("detects AMOUNT_MISMATCH and FEE_VARIANCE discrepancies accurately", () => {
    const acquirerRecords: AcquirerSettlementRecord[] = [
      {
        acquirerTxId: "ch_mismatch",
        intentId: "pi_mismatch_01",
        grossAmount: 4800n, // $48.00 settled instead of $50.00
        feeAmount: 200n,    // Higher fee than expected
        currency: "USD",
        settledAt: new Date(),
      },
    ];

    const internalRecords: InternalLedgerSummary[] = [
      {
        intentId: "pi_mismatch_01",
        transactionId: "tx_01",
        grossSettled: 5000n,
        feeRetained: 150n,
      },
    ];

    const report = matchSettlements({
      runId: "rec_run_04",
      acquirerRecords,
      internalRecords,
    });

    expect(report.matchedCount).toBe(0);
    expect(report.discrepancyCount).toBe(1);
    expect(report.discrepancies[0].reason).toBe("AMOUNT_MISMATCH");
    expect(report.discrepancies[0].deltaGross).toBe(-200n);
  });
});