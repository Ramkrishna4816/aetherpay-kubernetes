import { Effect, Schedule, Data } from "effect";
import { signWebhookPayload } from "./signer.js";
import { sendWebhook, WebhookEndpointError } from "./transport.js";
import type { PaymentEvent } from "../events.js";
import { recordWebhookFailure } from "../observability.js";

export class WebhookDispatchError extends Data.TaggedError("WebhookDispatchError")<{
  readonly endpoint: string;
  readonly reason: string;
  readonly statusCode?: number;
  readonly retryable: boolean;
}> {}

export interface WebhookEvent {
  readonly id: string;
  readonly event: string;
  readonly data: Record<string, unknown>;
}

const toWebhookEvent = (event: PaymentEvent | WebhookEvent): WebhookEvent =>
  "type" in event ? { id: event.id, event: event.type, data: event.data } : event;

// The application worker persists its own retry schedule through the webhook service.
export const dispatchWebhook = (params: {
  endpointUrl: string;
  event: PaymentEvent | WebhookEvent;
  secret: string;
  fetchFn?: typeof fetch;
}): Effect.Effect<number, WebhookDispatchError> => {
  const { endpointUrl, event: sourceEvent, secret, fetchFn } = params;
  const event = toWebhookEvent(sourceEvent);
  const body = JSON.stringify(event);
  const timeoutMs = 8000;
  const singleDeliveryAttempt = Effect.tryPromise({
    try: async () => {
      const status = fetchFn
        ? (await fetchFn(endpointUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Aether-Signature": signWebhookPayload(body, secret).header,
            "X-Aether-Event-Id": event.id,
            "User-Agent": "AetherPay-Webhook-Dispatcher/1.2",
          },
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        })).status
        : await sendWebhook({ endpoint: endpointUrl, eventId: event.id, body, secret, timeoutMs });
      if (status >= 500) {
        throw new WebhookDispatchError({ endpoint: endpointUrl, reason: "Merchant endpoint returned a server error.", statusCode: status, retryable: true });
      }
      return status;
    },
    catch: err => {
      recordWebhookFailure();
      if (err instanceof WebhookDispatchError) return err;
      return new WebhookDispatchError({
        endpoint: endpointUrl, reason: "Webhook request failed.", retryable: !(err instanceof WebhookEndpointError),
      });
    },
  });

  const schedule = Schedule.exponential("20 millis").pipe(Schedule.compose(Schedule.recurs(3)));
  return Effect.retry(singleDeliveryAttempt, { schedule, while: error => error.retryable });
};
