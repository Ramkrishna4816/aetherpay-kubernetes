import type { Request, Router } from "express";
import { Effect } from "effect";
import { PaymentIntentId, type Currency } from "../domain/paymentIntent.js";
import { GatewayError, type GatewayAuthRequest } from "../engine/algebra.js";
import { createPaymentIntent, makeSqlPaymentIntentRepository, serializePaymentIntent } from "../engine/paymentIntentRepository.js";
import { cancelPayment, capturePayment, completePaymentChallenge, executePaymentAttempt, refundPayment } from "../engine/orchestrator.js";
import { makeRedisEngineLayer } from "../engine/redisLayer.js";
import { runSqlPaymentOperation, type SqlPaymentOperationContext } from "../engine/sqlPaymentOperation.js";
import { executeChaosAwareCancel, executeChaosAwareCapture, executeChaosAwareCharge, executeChaosAwareRefund, type TraceSpan } from "../gateway/connector.js";
import { executeWithSmartFailover, type AcquirerAdapter, type AcquirerId } from "../gateway/router.js";
import { merchantChaos } from "../gateway/chaos.js";
import type { CircuitBreakerService } from "../gateway/circuitBreaker.js";
import { db, pgPool, redisClient } from "../infra/clients.js";
import { makeSqlLedgerRepository } from "../ledger/repository.js";
import { HttpError, asyncRoute, inputObject, invalid, isCurrency, missing, pathId, principal, runDomain } from "./http.js";
import { parseMinorAmount } from "./validation.js";
import { recordGatewayExecution, unresolvedOperation } from "./operations.js";

export const gatewayFees = { STRIPE: 290, ADYEN: 280, CHECKOUT: 270 } satisfies Record<AcquirerId, number>;
export const gatewayIds = Object.keys(gatewayFees) as AcquirerId[];

function idempotencyKey(req: Request) {
  const value = req.header("Idempotency-Key");
  if (!value || !/^[\x21-\x7e]{8,255}$/.test(value)) throw invalid("Idempotency-Key is required and must contain 8–255 visible ASCII characters.");
  return value;
}

function amount(value: unknown) {
  try { return parseMinorAmount(value); }
  catch { throw invalid("Amount must be a positive integer number of minor currency units."); }
}

type Lifecycle = "confirm" | "challenge" | "capture" | "cancel" | "refund";
type PaymentState = ReturnType<typeof serializePaymentIntent>;

const actionStatus: Record<string, string> = {
  RequiresAction: "ACTION_REQUIRED", Authorized: "AUTHORIZED", Captured: "CAPTURED",
  Cancelled: "CANCELLED", PartiallyRefunded: "PARTIALLY_REFUNDED", Refunded: "REFUNDED", Failed: "DECLINED",
};

function lifecycleResponse(operation: Lifecycle, state: PaymentState, trace: TraceSpan[], routedAcquirer?: AcquirerId, failoverAttempts?: number) {
  const status = actionStatus[state.status];
  if (!status) throw new HttpError(409, "invalid_state_transition", "The payment is in a state that does not support this operation.");
  const lastRefund = state.refunds?.at(-1);
  return {
    statusCode: state.status === "Failed" ? 402 : 200,
    body: {
      ...state,
      status,
      trace,
      ...(routedAcquirer ? { settledByAcquirer: routedAcquirer, failoverAttempts } : {}),
      ...(state.status === "Authorized" ? { ledgerStatus: "PENDING_CAPTURE" } : {}),
      ...(state.status === "Captured" || lastRefund ? { ledgerStatus: "COMMITTED" } : {}),
      ...(state.status === "Failed" ? { message: state.reason } : {}),
      ...(lastRefund && state.refundedAmount ? { remainingRefundableAmount: (BigInt(state.amount) - BigInt(state.refundedAmount)).toString() } : {}),
      ...(operation === "refund" && lastRefund ? { refundId: lastRefund.refundId, gatewayRefundId: lastRefund.gatewayRefundId, refundAmount: lastRefund.amount } : {}),
    },
  };
}

function acquirerFor(transactionId: string): AcquirerId | undefined {
  return gatewayIds.find((acquirer) => transactionId.toUpperCase().startsWith(`${acquirer}_`));
}

function makePaymentEngine(context: SqlPaymentOperationContext, merchantId: string, circuitBreaker: CircuitBreakerService, token?: string) {
  const chaos = merchantChaos(merchantId);
  const trace: TraceSpan[] = [];
  let routedAcquirer: AcquirerId | undefined;
  let failoverAttempts: number | undefined;
  const stableKey = context.operationId;
  const ledger = makeSqlLedgerRepository(context.db);
  const repository = makeSqlPaymentIntentRepository(context.db, stableKey);
  const adapters = Object.fromEntries(gatewayIds.map((id) => [id, {
    id, feeBps: gatewayFees[id], execute: (req: GatewayAuthRequest) => executeChaosAwareCharge(id, req, trace, chaos),
  }])) as Record<AcquirerId, AcquirerAdapter>;

  const auth = (req: GatewayAuthRequest) => {
    const request = { ...req, operationKey: stableKey };
    return context.gatewayEffect(() => {
      const pinned = gatewayIds.find((id) => id === request.acquirerId);
      if (pinned) {
        return executeChaosAwareCharge(pinned, request, trace, chaos).pipe(Effect.map((response) => ({
          response, acquirer: pinned, attempts: 1, spans: [...trace],
        })));
      }
      return executeWithSmartFailover(request, { currency: req.currency, cardBrand: "VISA" }, adapters, circuitBreaker).pipe(
        Effect.map((result) => ({ response: result.response, acquirer: result.finalAcquirer, attempts: result.auditTrail.length, spans: [...trace] })),
        Effect.mapError(() => new GatewayError({ code: "ALL_ACQUIRERS_EXHAUSTED", message: "Simulated gateways are temporarily unavailable." })),
      );
    }, token === "tok_unknown").pipe(Effect.map((result) => {
      routedAcquirer = result.acquirer;
      failoverAttempts = result.attempts;
      trace.splice(0, trace.length, ...result.spans);
      return result.response;
    }));
  };
  const pinned = <A,>(id: string, execute: (acquirer: AcquirerId) => Effect.Effect<A, GatewayError>) => {
    const acquirer = acquirerFor(id);
    if (!acquirer) return Effect.fail(new GatewayError({ code: "UNKNOWN_ACQUIRER", message: "Unknown simulation gateway." }));
    return context.gatewayEffect(() => execute(acquirer).pipe(Effect.map((response) => ({ response, spans: [...trace] }))))
      .pipe(Effect.map((result) => { trace.splice(0, trace.length, ...result.spans); return result.response; }));
  };
  const layer = makeRedisEngineLayer(
    redisClient, auth,
    (req) => pinned(req.gatewayTransactionId, (acquirer) => executeChaosAwareCapture(acquirer, { ...req, operationKey: stableKey }, trace, chaos)),
    (req) => pinned(req.gatewayTransactionId, (acquirer) => executeChaosAwareCancel(acquirer, { ...req, operationKey: stableKey }, trace, chaos)),
    repository, ledger,
    (req) => pinned(req.gatewayTransactionId, (acquirer) => executeChaosAwareRefund(acquirer, { ...req, operationKey: stableKey }, trace, chaos)),
    true,
  );
  return { repository, layer, trace, routing: () => ({ routedAcquirer, failoverAttempts }) };
}

const lifecycles = ["confirm", "challenge", "capture", "cancel", "refund"] as const satisfies readonly Lifecycle[];
interface LifecycleInput { token: string; approved: boolean | null; amount: string | null }

export function registerPaymentRoutes(api: Router, breakerFor: (merchantId: string) => CircuitBreakerService) {
  const create = (merchantId: string, key: string, input: { amount: string; currency: Currency }) => runSqlPaymentOperation(db, {
    merchantId, key, kind: "create", fingerprint: JSON.stringify([input.amount, input.currency]), requestJson: JSON.stringify(input),
  }, async (context) => {
    if (context.committedState) return context.committedState;
    const intent = createPaymentIntent({
      id: PaymentIntentId(`pi_${context.operationId.replaceAll("-", "")}`), amount: BigInt(input.amount), currency: input.currency,
    });
    await runDomain(makeSqlPaymentIntentRepository(context.db, context.operationId).create(intent, merchantId));
    return serializePaymentIntent(intent);
  });

  const operate = (operation: Lifecycle, merchantId: string, intentId: PaymentIntentId, key: string, input: LifecycleInput) => {
    const { token, approved } = input;
    const fingerprint = JSON.stringify([token, approved, input.amount]);
    return runSqlPaymentOperation(db, {
      merchantId, key, kind: operation, intentId, fingerprint, requestJson: JSON.stringify(input),
    }, async (context) => {
      const log = (outcome: string, trace: TraceSpan[]) => recordGatewayExecution(context.db, {
        operationId: context.operationId, merchantId, paymentIntentId: intentId, operation, outcome, trace,
      });
      if (context.committedState) {
        const receipt = context.storedGatewayResult as { spans?: TraceSpan[]; acquirer?: AcquirerId; attempts?: number } | null;
        const trace = receipt?.spans ?? [];
        await log(context.committedState.status, trace);
        return lifecycleResponse(operation, context.committedState, trace, receipt?.acquirer, receipt?.attempts);
      }
      const { repository, layer, trace, routing } = makePaymentEngine(context, merchantId, breakerFor(merchantId), token);
      const current = await runDomain(repository.get(intentId, merchantId));
      if (!current) throw missing("Payment intent");
      try {
        const state = await runDomain(Effect.provide(
          operation === "confirm"
            ? (current._tag === "RequiresPaymentMethod" || current._tag === "Processing"
              ? executePaymentAttempt(intentId, token, true) : Effect.succeed(current))
            : operation === "challenge" ? completePaymentChallenge(intentId, approved === true)
            : operation === "capture" ? capturePayment(intentId)
            : operation === "cancel" ? cancelPayment(intentId)
            : refundPayment(intentId, `ref_${context.operationId.replaceAll("-", "")}`, input.amount === null ? null : BigInt(input.amount)),
          layer,
        ));
        await log(state._tag, trace);
        const { routedAcquirer, failoverAttempts } = routing();
        return lifecycleResponse(operation, serializePaymentIntent(state), trace, routedAcquirer, failoverAttempts);
      } catch (error) {
        await log(error instanceof GatewayError ? error.code : "ERROR", trace);
        throw error;
      }
    });
  };

  api.post("/v1/payment-intents", asyncRoute(async (req, res) => {
    const data = inputObject(req.body, ["amount", "currency"]);
    const minorAmount = amount(data.amount);
    const currency = data.currency;
    if (!isCurrency(currency)) throw invalid("Currency must be USD, EUR, GBP, or INR.");
    res.status(201).json(await create(principal(res).merchantId, idempotencyKey(req), { amount: minorAmount.toString(), currency }));
  }));

  api.get("/v1/payment-intents/:id", asyncRoute(async (req, res) => {
    const intentId = PaymentIntentId(pathId(req.params.id, 64));
    const state = await runDomain(makeSqlPaymentIntentRepository(db).get(intentId, principal(res).merchantId));
    if (!state) throw missing("Payment intent");
    res.json(serializePaymentIntent(state));
  }));

  // Resume unresolved work with its original key, so a stored gateway reply is reused
  // and a repeated dispatch carries the same gateway operation key.
  api.post("/v1/payment-intents/:id/recover", asyncRoute(async (req, res) => {
    const intentId = PaymentIntentId(pathId(req.params.id, 64));
    const { merchantId } = principal(res);
    inputObject(req.body ?? {}, []);
    const pending = await unresolvedOperation(pgPool, merchantId, intentId);
    if (!pending) throw new HttpError(409, "no_pending_operation", "This payment has no operation awaiting recovery.");
    if (pending.request === null) {
      throw new HttpError(409, "original_key_required", "This operation predates stored requests. Retry it with its original idempotency key.");
    }
    if (pending.kind === "create") {
      await create(merchantId, pending.key, JSON.parse(pending.request) as { amount: string; currency: Currency });
      const state = await runDomain(makeSqlPaymentIntentRepository(db).get(intentId, merchantId));
      if (!state) throw missing("Payment intent");
      return res.json(serializePaymentIntent(state));
    }
    const result = await operate(pending.kind, merchantId, intentId, pending.key, JSON.parse(pending.request) as LifecycleInput);
    return res.status(result.statusCode).json(result.body);
  }));

  const paths: Record<Lifecycle, string> = {
    confirm: "/v1/payments/:id/confirm",
    challenge: "/v1/payment-intents/:id/challenge",
    capture: "/v1/payment-intents/:id/capture",
    cancel: "/v1/payment-intents/:id/cancel",
    refund: "/v1/payment-intents/:id/refunds",
  };
  for (const operation of lifecycles) {
    api.post(paths[operation], asyncRoute(async (req, res) => {
      const intentId = PaymentIntentId(pathId(req.params.id, 64));
      const key = idempotencyKey(req);
      const data = inputObject(req.body ?? {}, operation === "confirm" ? ["token"] : operation === "challenge" ? ["approved"] : operation === "refund" ? ["amount"] : []);
      const token = typeof data.token === "string" ? data.token.trim() : "";
      if (operation === "confirm" && !/^tok_[a-z0-9_]{1,80}$/.test(token)) {
        throw invalid("A simulated tok_ instrument is required. Submit only simulated instruments.");
      }
      if (operation === "challenge" && typeof data.approved !== "boolean") throw invalid("Choose whether the simulated challenge was approved.");
      const result = await operate(operation, principal(res).merchantId, intentId, key, {
        token,
        approved: typeof data.approved === "boolean" ? data.approved : null,
        amount: data.amount === undefined ? null : amount(data.amount).toString(),
      });
      res.status(result.statusCode).json(result.body);
    }));
  }
}
