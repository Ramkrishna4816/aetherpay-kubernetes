import { randomUUID } from "node:crypto";

export interface RequestMetricsSnapshot {
  readonly startedAt: string;
  readonly uptimeSeconds: number;
  readonly requests: number;
  readonly responses2xx: number;
  readonly responses4xx: number;
  readonly responses5xx: number;
  readonly totalLatencyMs: number;
  readonly gatewayRetries: number;
  readonly gatewayFailovers: number;
  readonly circuitBreakerTrips: number;
  readonly webhookFailures: number;
  readonly reconciliationDiscrepancies: number;
}

const startedAt = new Date();
let requests = 0;
let responses2xx = 0;
let responses4xx = 0;
let responses5xx = 0;
let totalLatencyMs = 0;
let gatewayRetries = 0;
let gatewayFailovers = 0;
let circuitBreakerTrips = 0;
let webhookFailures = 0;
let reconciliationDiscrepancies = 0;

export const newRequestId = (incoming?: string): string => {
  const value = incoming?.trim();
  if (value && /^[A-Za-z0-9._:-]{8,128}$/.test(value)) return value;
  return `req_${randomUUID().replaceAll("-", "")}`;
};

export const recordRequest = (statusCode: number, durationMs: number): void => {
  requests += 1;
  totalLatencyMs += Math.max(0, durationMs);
  if (statusCode >= 500) responses5xx += 1;
  else if (statusCode >= 400) responses4xx += 1;
  else responses2xx += 1;
};

export const recordGatewayRetry = (): void => { gatewayRetries += 1; };
export const recordGatewayFailover = (): void => { gatewayFailovers += 1; };
export const recordCircuitBreakerTrip = (): void => { circuitBreakerTrips += 1; };
export const recordWebhookFailure = (): void => { webhookFailures += 1; };
export const recordReconciliationDiscrepancy = (count = 1): void => { reconciliationDiscrepancies += Math.max(0, count); };

export const metricsSnapshot = (): RequestMetricsSnapshot => ({
  startedAt: startedAt.toISOString(),
  uptimeSeconds: Math.floor((Date.now() - startedAt.getTime()) / 1000),
  requests,
  responses2xx,
  responses4xx,
  responses5xx,
  totalLatencyMs,
  gatewayRetries,
  gatewayFailovers,
  circuitBreakerTrips,
  webhookFailures,
  reconciliationDiscrepancies,
});

export const resetMetricsForTests = (): void => {
  requests = 0;
  responses2xx = 0;
  responses4xx = 0;
  responses5xx = 0;
  totalLatencyMs = 0;
  gatewayRetries = 0;
  gatewayFailovers = 0;
  circuitBreakerTrips = 0;
  webhookFailures = 0;
  reconciliationDiscrepancies = 0;
};

export const redactSensitive = (value: unknown): unknown => {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(redactSensitive);
  const input = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(input)) {
    if (/token|secret|password|authorization|card(number)?|cvv|cvc/i.test(key)) {
      output[key] = "[REDACTED]";
    } else {
      output[key] = redactSensitive(entry);
    }
  }
  return output;
};
