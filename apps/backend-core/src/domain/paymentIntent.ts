import { Data, Brand } from "effect";

export type PaymentIntentId = string & Brand.Brand<"PaymentIntentId">;
export const PaymentIntentId = Brand.nominal<PaymentIntentId>();

export type Currency = "USD" | "EUR" | "GBP" | "INR";

export type MinorUnits = bigint & Brand.Brand<"MinorUnits">;
export const MinorUnits = Brand.nominal<MinorUnits>();

export class RequiresPaymentMethod extends Data.TaggedClass("RequiresPaymentMethod")<{
  readonly intentId: PaymentIntentId;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly createdAt: Date;
}> {}

export class Processing extends Data.TaggedClass("Processing")<{
  readonly intentId: PaymentIntentId;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly paymentMethodToken: string;
  readonly attemptCount: number;
  readonly startedAt: Date;
  readonly actionAcquirerId?: string;
}> {}

export class RequiresAction extends Data.TaggedClass("RequiresAction")<{
  readonly intentId: PaymentIntentId;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly paymentMethodToken: string;
  readonly redirectUrl: string;
  readonly attemptCount: number;
  readonly actionAcquirerId?: string;
}> {}

export class Authorized extends Data.TaggedClass("Authorized")<{
  readonly intentId: PaymentIntentId;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly gatewayTransactionId: string;
  readonly acquirerId: string;
  readonly authorizedAt: Date;
}> {}

export class Cancelled extends Data.TaggedClass("Cancelled")<{
  readonly intentId: PaymentIntentId;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly gatewayTransactionId: string;
  readonly gatewayCancellationId: string;
  readonly acquirerId: string;
  readonly cancelledAt: Date;
}> {}

export class Captured extends Data.TaggedClass("Captured")<{
  readonly intentId: PaymentIntentId;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly gatewayTransactionId: string;
  readonly gatewayCaptureId: string;
  readonly acquirerId: string;
  readonly capturedAt: Date;
}> {}

export interface RefundRecord {
  readonly refundId: string;
  readonly gatewayRefundId: string;
  readonly amount: MinorUnits;
  readonly createdAt: Date;
}

export class PartiallyRefunded extends Data.TaggedClass("PartiallyRefunded")<{
  readonly intentId: PaymentIntentId;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly gatewayTransactionId: string;
  readonly gatewayCaptureId: string;
  readonly acquirerId: string;
  readonly refundedAmount: MinorUnits;
  readonly refunds: readonly RefundRecord[];
  readonly refundedAt: Date;
}> {}

export class Refunded extends Data.TaggedClass("Refunded")<{
  readonly intentId: PaymentIntentId;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly gatewayTransactionId: string;
  readonly gatewayCaptureId: string;
  readonly acquirerId: string;
  readonly refundedAmount: MinorUnits;
  readonly refunds: readonly RefundRecord[];
  readonly refundedAt: Date;
}> {}

export class Failed extends Data.TaggedClass("Failed")<{
  readonly intentId: PaymentIntentId;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly reason: string;
  readonly code: string;
  readonly failedAt: Date;
}> {}

export type PaymentIntentState =
  | RequiresPaymentMethod
  | Processing
  | RequiresAction
  | Authorized
  | Captured
  | PartiallyRefunded
  | Refunded
  | Cancelled
  | Failed;
