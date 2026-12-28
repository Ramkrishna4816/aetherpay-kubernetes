import { Either } from "effect";
import { JournalTransaction, AccountId, PostingLine } from "./types.js";
import { validateJournalTransaction } from "./engine.js";
import { LedgerInvariantViolationError, InvalidPostingAmountError } from "./types.js";
import { PaymentIntentId, MinorUnits } from "../domain/paymentIntent.js";

export interface RefundParams {
  readonly refundId: string;
  readonly originalTransactionId: string;
  readonly intentId: PaymentIntentId;
  readonly refundAmount: bigint; // In minor units
  readonly originalGrossAmount: bigint;
  readonly totalPreviouslyRefunded: bigint;
  readonly gatewayEscrowAccount: AccountId;
  readonly merchantSettlementAccount: AccountId;
  readonly platformFeeAccount: AccountId;
  readonly reversePlatformFee?: boolean;
}

export class RefundLimitExceededError extends Error {
  readonly _tag = "RefundLimitExceededError" as const;
  constructor(public readonly requested: bigint, public readonly available: bigint) {
    super(`Cannot refund ${requested} cents. Only ${available} cents available on intent.`);
    this.name = "RefundLimitExceededError";
  }
}

/**
 * Constructs an immutable inverting transaction for a full or partial refund.
 */
export const buildRefundTransaction = (
  params: RefundParams
): Either.Either<JournalTransaction, LedgerInvariantViolationError | InvalidPostingAmountError | RefundLimitExceededError> => {
  const {
    refundId,
    intentId,
    refundAmount,
    originalGrossAmount,
    totalPreviouslyRefunded,
    gatewayEscrowAccount,
    merchantSettlementAccount,
    platformFeeAccount,
    reversePlatformFee = true,
  } = params;

  // 1. Guard against over-refunding
  const availableToRefund = originalGrossAmount - totalPreviouslyRefunded;
  if (refundAmount <= 0n || refundAmount > availableToRefund) {
    return Either.left(new RefundLimitExceededError(refundAmount, availableToRefund));
  }

  // Calculate proportional fee reversal if active (e.g. 3% standard rate)
  // For simplicity, if reversePlatformFee is false, merchant absorbs 100% of the refund.
  let feePortion = 0n;
  if (reversePlatformFee) {
    // Proportional fee calculation: (refundAmount / originalGrossAmount) * estimated fee
    feePortion = ((totalPreviouslyRefunded + refundAmount) * 3n) / 100n
      - (totalPreviouslyRefunded * 3n) / 100n; // cumulative rounding conserves the original fee
  }

  const merchantPortion = refundAmount - feePortion;

  const postings: PostingLine[] = [
    // Return money from escrow bank account (Credit Asset)
    {
      accountId: gatewayEscrowAccount,
      direction: "CREDIT",
      amount: MinorUnits(refundAmount),
    },
    // Deduct funds from merchant balance (Debit Liability)
    {
      accountId: merchantSettlementAccount,
      direction: "DEBIT",
      amount: MinorUnits(merchantPortion),
    },
  ];

  // If fees are reversed, debit the platform revenue account
  if (feePortion > 0n) {
    postings.push({
      accountId: platformFeeAccount,
      direction: "DEBIT",
      amount: MinorUnits(feePortion),
    });
  }

  const tx = new JournalTransaction({
    id: refundId,
    intentId,
    description: `Refund for TX ${params.originalTransactionId} (${refundAmount} minor units)`,
    postings: postings.filter(p => p.amount > 0n),
    timestamp: new Date(),
  });

  // Verify zero-sum mathematical balance before returning
  const validation = validateJournalTransaction(tx);
  if (Either.isLeft(validation)) {
    return Either.left(validation.left);
  }

  return Either.right(tx);
};