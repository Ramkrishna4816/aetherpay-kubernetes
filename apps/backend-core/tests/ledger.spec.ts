import { describe, it, expect } from "vitest";
import { Either } from "effect";
import {
  AccountId,
  JournalTransaction,
} from "../src/ledger/types.js";
import {
  validateJournalTransaction,
  buildPaymentSettlementTransaction,
} from "../src/ledger/engine.js";
import { PaymentIntentId, MinorUnits } from "../src/domain/paymentIntent.js";

describe("Day 4: Immutable Double-Entry Ledger Core", () => {
  const intentId = PaymentIntentId("pi_ledger_001");
  const escrowAcct = AccountId("Assets:GatewayEscrow");
  const merchantAcct = AccountId("Liabilities:MerchantPayable");
  const feeAcct = AccountId("Revenue:PlatformFees");

  it("successfully validates a perfectly balanced 2-legged journal transaction", () => {
    const tx = new JournalTransaction({
      id: "tx_balanced_2leg",
      intentId,
      description: "Direct Escrow to Merchant transfer",
      postings: [
        { accountId: escrowAcct, direction: "DEBIT", amount: MinorUnits(10000n) },
        { accountId: merchantAcct, direction: "CREDIT", amount: MinorUnits(10000n) },
      ],
      timestamp: new Date(),
    });

    const result = validateJournalTransaction(tx);
    expect(Either.isRight(result)).toBe(true);
  });

  it("constructs and validates a 3-legged payment settlement with fee split", () => {
    // $100.00 Gross: $97.00 to Merchant, $3.00 Fee to Platform
    const split = buildPaymentSettlementTransaction({
      transactionId: "tx_split_100",
      intentId,
      grossAmount: 10000n,
      platformFeeAmount: 300n,
      gatewayEscrowAccount: escrowAcct,
      merchantSettlementAccount: merchantAcct,
      platformFeeAccount: feeAcct,
    });

    expect(Either.isRight(split)).toBe(true);
    if (Either.isRight(split)) {
      expect(split.right.postings).toHaveLength(3);
    }
  });

  it("strictly rejects unbalanced transactions (invariant violation: sum != 0)", () => {
    const unbalancedTx = new JournalTransaction({
      id: "tx_unbalanced",
      intentId,
      description: "Corrupted balance transaction",
      postings: [
        { accountId: escrowAcct, direction: "DEBIT", amount: MinorUnits(10000n) },
        { accountId: merchantAcct, direction: "CREDIT", amount: MinorUnits(8000n) },
      ],
      timestamp: new Date(),
    });

    const result = validateJournalTransaction(unbalancedTx);
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      expect(result.left._tag).toBe("LedgerInvariantViolationError");
      if (result.left._tag === "LedgerInvariantViolationError") {
        expect(result.left.delta).toBe(2000n);
      }
    }
  });

  it("rejects non-positive posting amounts (<= 0)", () => {
    const invalidAmountTx = new JournalTransaction({
      id: "tx_zero_amount",
      intentId,
      description: "Invalid zero amount",
      postings: [
        { accountId: escrowAcct, direction: "DEBIT", amount: MinorUnits(0n) },
        { accountId: merchantAcct, direction: "CREDIT", amount: MinorUnits(0n) },
      ],
      timestamp: new Date(),
    });

    const result = validateJournalTransaction(invalidAmountTx);
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      expect(result.left._tag).toBe("InvalidPostingAmountError");
    }
  });
});