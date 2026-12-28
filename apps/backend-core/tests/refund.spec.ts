import { describe, it, expect } from "vitest";
import { Either } from "effect";
import { buildRefundTransaction } from "../src/ledger/refund.js";
import { AccountId } from "../src/ledger/types.js";
import { PaymentIntentId } from "../src/domain/paymentIntent.js";

describe("Day 11: Refunds, Disputes & Double-Entry Inversions", () => {
  const escrowAcct = AccountId("Assets:GatewayEscrow");
  const merchantAcct = AccountId("Liabilities:MerchantPayable");
  const feeAcct = AccountId("Revenue:PlatformFees");

  it("constructs a zero-sum balanced refund transaction", () => {
    const result = buildRefundTransaction({
      refundId: "ref_001",
      originalTransactionId: "tx_orig_100",
      intentId: PaymentIntentId("pi_test_100"),
      refundAmount: 5000n, // Full $50.00 refund
      originalGrossAmount: 5000n,
      totalPreviouslyRefunded: 0n,
      gatewayEscrowAccount: escrowAcct,
      merchantSettlementAccount: merchantAcct,
      platformFeeAccount: feeAcct,
      reversePlatformFee: true,
    });

    expect(Either.isRight(result)).toBe(true);

    if (Either.isRight(result)) {
      const tx = result.right;
      // Inverted directions: Escrow is Credited, Merchant/Fee are Debited
      const escrowPosting = tx.postings.find((p) => p.accountId === escrowAcct);
      expect(escrowPosting?.direction).toBe("CREDIT");
      expect(escrowPosting?.amount).toBe(5000n);

      const totalDebits = tx.postings
        .filter((p) => p.direction === "DEBIT")
        .reduce((sum, p) => sum + p.amount, 0n);

      const totalCredits = tx.postings
        .filter((p) => p.direction === "CREDIT")
        .reduce((sum, p) => sum + p.amount, 0n);

      // Verify zero-sum balance: debits == credits
      expect(totalDebits).toBe(totalCredits);
    }
  });

  it("supports partial refunds within the remaining captured balance", () => {
    const result = buildRefundTransaction({
      refundId: "ref_002",
      originalTransactionId: "tx_orig_100",
      intentId: PaymentIntentId("pi_test_100"),
      refundAmount: 2000n, // Partial $20.00 refund
      originalGrossAmount: 5000n,
      totalPreviouslyRefunded: 1000n, // $10.00 was already refunded previously
      gatewayEscrowAccount: escrowAcct,
      merchantSettlementAccount: merchantAcct,
      platformFeeAccount: feeAcct,
    });

    expect(Either.isRight(result)).toBe(true);
    if (Either.isRight(result)) {
      const escrowPosting = result.right.postings.find((p) => p.accountId === escrowAcct);
      expect(escrowPosting?.amount).toBe(2000n);
    }
  });

  it("rejects refunds that exceed the remaining captured balance", () => {
    const result = buildRefundTransaction({
      refundId: "ref_003",
      originalTransactionId: "tx_orig_100",
      intentId: PaymentIntentId("pi_test_100"),
      refundAmount: 4500n, // Attempting $45.00 refund
      originalGrossAmount: 5000n,
      totalPreviouslyRefunded: 1000n, // Only $40.00 remains available
      gatewayEscrowAccount: escrowAcct,
      merchantSettlementAccount: merchantAcct,
      platformFeeAccount: feeAcct,
    });

    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      // @ts-ignore
      expect(result.left._tag).toBe("RefundLimitExceededError");
    }
  });
});