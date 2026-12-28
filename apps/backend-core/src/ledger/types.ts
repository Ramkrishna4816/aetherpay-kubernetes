import { Data, Brand } from "effect";
import { PaymentIntentId, MinorUnits, Currency } from "../domain/paymentIntent.js";

export type AccountId = string & Brand.Brand<"AccountId">;
export const AccountId = Brand.nominal<AccountId>();

export type AccountType =
  | "ASSET"
  | "LIABILITY"
  | "EQUITY"
  | "REVENUE"
  | "EXPENSE";

export interface Account {
  readonly id: AccountId;
  readonly type: AccountType;
  readonly currency: Currency;
  readonly description: string;
}

export type EntryDirection = "DEBIT" | "CREDIT";

export interface PostingLine {
  readonly accountId: AccountId;
  readonly direction: EntryDirection;
  readonly amount: MinorUnits;
}

export class JournalTransaction extends Data.TaggedClass("JournalTransaction")<{
  readonly id: string;
  readonly intentId: PaymentIntentId;
  readonly description: string;
  readonly postings: readonly PostingLine[];
  readonly timestamp: Date;
}> {}

export class LedgerInvariantViolationError extends Data.TaggedError("LedgerInvariantViolationError")<{
  readonly transactionId: string;
  readonly totalDebits: bigint;
  readonly totalCredits: bigint;
  readonly delta: bigint;
}> {}

export class InvalidPostingAmountError extends Data.TaggedError("InvalidPostingAmountError")<{
  readonly accountId: string;
  readonly amount: bigint;
}> {}