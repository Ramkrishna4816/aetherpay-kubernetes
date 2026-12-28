import { Either } from "effect";
import {
  JournalTransaction,
  PostingLine,
  LedgerInvariantViolationError,
  InvalidPostingAmountError,
} from "./types.js";

export const validateJournalTransaction = (
  tx: JournalTransaction
): Either.Either<JournalTransaction, LedgerInvariantViolationError | InvalidPostingAmountError> => {
  let totalDebits = 0n;
  let totalCredits = 0n;

  for (const posting of tx.postings) {
    if (posting.amount <= 0n) {
      return Either.left(
        new InvalidPostingAmountError({
          accountId: posting.accountId,
          amount: posting.amount,
        })
      );
    }

    if (posting.direction === "DEBIT") {
      totalDebits += posting.amount;
    } else {
      totalCredits += posting.amount;
    }
  }

  const delta = totalDebits - totalCredits;
  if (delta !== 0n) {
    return Either.left(
      new LedgerInvariantViolationError({
        transactionId: tx.id,
        totalDebits,
        totalCredits,
        delta,
      })
    );
  }

  return Either.right(tx);
};

export const buildPaymentSettlementTransaction = (params: {
  transactionId: string;
  intentId: any;
  grossAmount: bigint;
  platformFeeAmount: bigint;
  gatewayEscrowAccount: any;
  merchantSettlementAccount: any;
  platformFeeAccount: any;
}): Either.Either<JournalTransaction, LedgerInvariantViolationError | InvalidPostingAmountError> => {
  const merchantNet = params.grossAmount - params.platformFeeAmount;

  const postings: PostingLine[] = [
    {
      accountId: params.gatewayEscrowAccount,
      direction: "DEBIT",
      amount: params.grossAmount as any,
    },
    {
      accountId: params.merchantSettlementAccount,
      direction: "CREDIT",
      amount: merchantNet as any,
    },
    {
      accountId: params.platformFeeAccount,
      direction: "CREDIT",
      amount: params.platformFeeAmount as any,
    },
  ];

  const tx = new JournalTransaction({
    id: params.transactionId,
    intentId: params.intentId,
    description: "Customer capture split: settlement and platform fee",
    postings,
    timestamp: new Date(),
  });

  return validateJournalTransaction(tx);
};