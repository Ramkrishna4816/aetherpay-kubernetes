import express from "express";
import cors from "cors";
import { Effect } from "effect";
import { GatewayError } from "../engine/algebra.js";
import { RefundLimitExceededError } from "../ledger/refund.js";
import { db, pgPool, redisClient } from "../infra/clients.js";
import { loadRuntimeConfig, type RuntimeConfig } from "../infra/runtimeConfig.js";
import { DEFAULT_CIRCUIT_CONFIG, makeCircuitBreakerLive } from "../gateway/circuitBreaker.js";
import { makeMerchantRegistry, merchantChaos, updateAcquirerChaos } from "../gateway/chaos.js";
import { resolveAcquirerPriority } from "../gateway/router.js";
import { metricsSnapshot, newRequestId, recordRequest } from "../observability.js";
import { verifyLedgerIntegrity } from "../reconciliation/fetcher.js";
import { openSandbox, sandboxHours } from "../demo/sandbox.js";
import { createWebhookService, DEMO_RECEIVERS, WebhookEndpointError, WEBHOOK_DELIVERY_STATUSES, webhookWorkerFresh, type ReplayResult } from "../webhook/lifecycle.js";
import { registerDemoReceiver } from "../webhook/receiver.js";
import { makeAuthService, sandboxPrefix, validApiScope } from "./auth.js";
import { HttpError, asyncRoute, currencies, inputObject, invalid, isCurrency, missing, pagination, pathId, principal, queryValue, runDomain } from "./http.js";
import { analytics, gatewayExecutions, ledgerBalances, listLedger, listPayments, overview, paymentTimeline, unresolvedCount } from "./operations.js";
import { gatewayFees, gatewayIds, registerPaymentRoutes } from "./paymentRoutes.js";
import { makeClientAddress } from "./clientAddress.js";
import { shareCheck } from "./health.js";
import { clientNetwork, makeRedisRateLimiter, type RateLimitOptions } from "./rateLimit.js";
import { listReconciliationRuns, reconciliationRun, recordReconciliation, simulatedSettlementFeed } from "./reconciliation.js";

export async function dependencyStatus() {
  const [postgres, redis] = await Promise.allSettled([
    db.selectFrom("payment_intents").select("id").limit(1).execute(),
    redisClient.ping(),
  ]);
  return {
    status: postgres.status === "fulfilled" && redis.status === "fulfilled" ? "ok" : "degraded",
    postgres: postgres.status === "fulfilled" ? "connected" : "unavailable",
    redis: redis.status === "fulfilled" ? "connected" : "unavailable",
  };
}

const requireDashboard: express.RequestHandler = (_req, res, next) => {
  if (principal(res).kind !== "session") return next(new HttpError(403, "forbidden", "A dashboard session is required."));
  next();
};

const requireSystemAdmin: express.RequestHandler = (_req, res, next) => {
  const user = principal(res);
  if (user.kind !== "session" || user.role !== "system_admin") return next(new HttpError(403, "forbidden", "This operation requires a system administrator."));
  next();
};

// Fault injection only ever reaches the caller's own merchant.
const requireFaultControl: express.RequestHandler = (_req, res, next) => {
  const user = principal(res);
  if (user.kind !== "session" || user.role !== "system_admin" && user.role !== "demo") {
    return next(new HttpError(403, "forbidden", "This operation requires a system administrator or a demo sandbox."));
  }
  next();
};

const demoEndpointLimit = 5;
// Bounds the storage one anonymous visitor can consume, since ledger rows are permanent.
const demoWriteLimit = 500;
// Long enough for a person to watch a breaker open and recover.
const circuitConfig = { ...DEFAULT_CIRCUIT_CONFIG, cooldownMs: 30_000 };

function tag(error: unknown) {
  return typeof error === "object" && error !== null && "_tag" in error ? error._tag : undefined;
}

function publicError(error: unknown) {
  if (error instanceof HttpError) return error;
  if (error instanceof WebhookEndpointError) return invalid(error.message);
  if (error instanceof RefundLimitExceededError) {
    return new HttpError(409, "refund_limit_exceeded", "The requested refund exceeds the available amount.", {
      requested: error.requested.toString(), available: error.available.toString(),
    });
  }
  if (error instanceof GatewayError) {
    if (error.code === "OUTCOME_UNKNOWN") return new HttpError(503, "gateway_outcome_unknown", "The simulated gateway outcome is pending. Retry with the original idempotency key.");
    return new HttpError(502, "gateway_unavailable", "The simulated gateway could not complete this operation.");
  }
  switch (tag(error)) {
    case "IdempotencyConflictError": return new HttpError(409, "idempotency_conflict", "An existing payment operation conflicts with this request. Use the original key and inputs when retrying.");
    case "IntentNotFoundError": return missing("Payment intent");
    case "InvalidStateTransitionError": return new HttpError(409, "invalid_state_transition", "The payment is in a state that does not support this operation.");
    case "LockAcquisitionError": return new HttpError(409, "concurrent_modification", "A payment operation is already in progress.");
  }
  if (typeof error === "object" && error !== null && "type" in error) {
    if (error.type === "entity.too.large") return new HttpError(413, "payload_too_large", "The request body is too large.");
    if (error.type === "entity.parse.failed") return new HttpError(400, "invalid_json", "The request body contains invalid JSON.");
  }
  if (error instanceof URIError) return invalid("Invalid request URL.");
  return new HttpError(500, "internal_error", "The request could not be completed.");
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createServer(config: RuntimeConfig = loadRuntimeConfig()) {
  const app = express();
  const auth = makeAuthService(pgPool);
  const webhooks = createWebhookService(pgPool, config.webhookOptions);
  const breakerFor = makeMerchantRegistry(() => Effect.runSync(makeCircuitBreakerLive(circuitConfig)));
  app.disable("x-powered-by");
  app.set("trust proxy", config.clientAddress.header ? false : config.clientAddress.trustedProxy ?? (config.trustProxyHops || false));
  const clientAddress = makeClientAddress({
    ...config.clientAddress, warn: (reason, peer) => console.warn(JSON.stringify({ event: "client_address_unavailable", reason, peer })),
  });
  const rateLimiter = (options: RateLimitOptions) => makeRedisRateLimiter(redisClient, { identity: (req) => clientNetwork(clientAddress(req)), ...options });
  // During an outage each result is fresh, so recovery shows at once.
  const dependencies = shareCheck(dependencyStatus, { ttlMs: 2000, reusable: (state) => state.status === "ok" });
  app.use((req, res, next) => {
    const requestId = newRequestId(req.header("X-Request-Id"));
    const startedAt = Date.now();
    res.set({
      "X-Request-Id": requestId, "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
    });
    res.on("finish", () => recordRequest(res.statusCode, Date.now() - startedAt));
    const origin = req.header("Origin");
    if (origin && !config.origins.includes(origin)) return next(new HttpError(403, "origin_forbidden", "This origin is not allowed."));
    next();
  });
  app.use(cors({
    origin: config.origins, methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-Request-Id"],
    exposedHeaders: ["X-Request-Id", "Retry-After"], maxAge: 600,
  }));
  // Used when API and worker are separate processes. A combined process serves the receiver on a loopback port instead.
  if (config.demoReceiver === "shared") registerDemoReceiver(app, webhooks);
  app.use(express.json({ limit: "512kb" }));

  // Liveness must not depend on PostgreSQL or Redis. Restarting this process cannot repair them.
  app.get("/live", (_req, res) => res.json({ status: "alive" }));
  app.get("/health", asyncRoute(async (_req, res) => {
    const state = await dependencies();
    res.status(state.status === "ok" ? 200 : 503).json({ ...state, service: "AetherPay API Engine" });
  }));
  app.get("/ready", asyncRoute(async (_req, res) => {
    const state = await dependencies();
    res.status(state.status === "ok" ? 200 : 503).json({ status: state.status === "ok" ? "ready" : "not_ready" });
  }));

  const authenticate: express.RequestHandler = (req, res, next) => {
    const token = /^Bearer ([A-Za-z0-9_-]{1,128})$/i.exec(req.header("Authorization") ?? "")?.[1];
    if (!token) {
      res.set("WWW-Authenticate", "Bearer");
      return next(new HttpError(401, "unauthorized", "Sign in or provide a valid API key."));
    }
    void auth.authenticate(token).then((user) => {
      if (!user) {
        res.set("WWW-Authenticate", "Bearer");
        return next(new HttpError(401, "unauthorized", "Sign in or provide a valid API key."));
      }
      res.locals.principal = user;
      res.locals.bearerToken = token;
      next();
    }).catch(next);
  };
  const loginLimiter = rateLimiter({ limit: 10, windowMs: 60_000, keyPrefix: "aetherpay:login" });
  const readLimiter = rateLimiter({ limit: 240, windowMs: 60_000, keyPrefix: "aetherpay:read" });
  const writeLimiter = rateLimiter({ limit: config.writeRateLimit, windowMs: config.writeRateWindowMs });
  app.get("/metrics", readLimiter, authenticate, requireSystemAdmin, (_req, res) => res.json(metricsSnapshot()));

  const api = express.Router();
  app.use("/api", api);
  api.post("/auth/login", loginLimiter, asyncRoute(async (req, res) => {
    const data = inputObject(req.body, ["username", "password"]);
    const session = await auth.login(data.username, data.password);
    if (!session) throw new HttpError(401, "invalid_credentials", "Invalid username or password.");
    res.json(session);
  }));
  api.get("/demo", readLimiter, (_req, res) => { res.json({ enabled: config.demo, hours: sandboxHours }); });
  if (config.demo) {
    const demoLimiter = rateLimiter({ limit: 6, windowMs: 600_000, keyPrefix: "aetherpay:demo" });
    api.post("/demo/session", demoLimiter, asyncRoute(async (req, res) => {
      inputObject(req.body ?? {}, []);
      res.status(201).json(await openSandbox(pgPool, db, webhooks, { dailyLimit: config.demoDailyLimit, maxDatabaseMb: config.demoMaxDatabaseMb }));
    }));
  }
  api.use((req, res, next) => (req.method === "GET" ? readLimiter : writeLimiter)(req, res, next));
  api.use(authenticate, (req, res, next) => {
    const user = principal(res);
    const paymentResource = req.path === "/payment-intents" || /^\/v1\/(payment-intents(?:\/|$)|payments\/)/.test(req.path);
    if (user.kind === "api_key" && (!paymentResource || req.method !== "GET" && user.scope !== "payments:write")) {
      return next(new HttpError(403, "forbidden", "This credential does not have access to the requested operation."));
    }
    next();
  });
  api.get("/auth/session", requireDashboard, (_req, res) => {
    const user = principal(res);
    if (user.kind === "session") res.json({ username: user.username, merchantId: user.merchantId, role: user.role, expiresAt: user.expiresAt });
  });
  api.delete("/auth/session", requireDashboard, asyncRoute(async (_req, res) => {
    await auth.logout(res.locals.bearerToken as string);
    res.status(204).end();
  }));

  const sandboxLimiter = rateLimiter({
    limit: demoWriteLimit, windowMs: sandboxHours * 3_600_000, keyPrefix: "aetherpay:sandbox", identity: (_req, res) => principal(res).merchantId,
  });
  api.use((req, res, next) => req.method !== "GET" && principal(res).merchantId.startsWith(sandboxPrefix) ? sandboxLimiter(req, res, next) : next());

  registerPaymentRoutes(api, breakerFor);
  api.get("/payment-intents/:id/timeline", requireDashboard, asyncRoute(async (req, res) =>
    res.json(await paymentTimeline(pgPool, principal(res).merchantId, pathId(req.params.id, 64)))));
  api.get("/operations/analytics", requireDashboard, asyncRoute(async (req, res) => res.json(await analytics(pgPool, req, principal(res).merchantId))));
  api.get("/ledger/balances", requireDashboard, asyncRoute(async (_req, res) => res.json(await ledgerBalances(pgPool, principal(res).merchantId))));
  api.get("/payment-intents", asyncRoute(async (req, res) => res.json(await listPayments(pgPool, req, principal(res).merchantId))));
  api.get("/operations/overview", requireDashboard, asyncRoute(async (_req, res) => res.json(await overview(pgPool, principal(res).merchantId))));
  api.get("/ledger", requireDashboard, asyncRoute(async (req, res) => res.json(await listLedger(pgPool, req, principal(res).merchantId))));
  api.get("/gateways", requireDashboard, asyncRoute(async (_req, res) => {
    const breaker = breakerFor(principal(res).merchantId);
    const gateways = await Promise.all(gatewayIds.map(async (id) => {
      const state = await runDomain(breaker.getStatus(id));
      return {
        id, feeBps: gatewayFees[id], circuitState: state._tag,
        consecutiveFailures: state._tag === "Closed" ? state.consecutiveFailures : null,
        reason: state._tag === "Open" ? state.reason : null,
        retryAt: state._tag === "Open" ? new Date(state.openedAt + circuitConfig.cooldownMs) : null,
      };
    }));
    res.json({ gateways, circuit: circuitConfig, routing: currencies.map((currency) => ({ currency, priority: resolveAcquirerPriority({ currency }) })),
      executions: await gatewayExecutions(pgPool, principal(res).merchantId) });
  }));
  api.post("/gateways/:id/reset", requireFaultControl, asyncRoute(async (req, res) => {
    const id = gatewayIds.find((gateway) => gateway === req.params.id);
    if (!id) throw missing("Gateway");
    await runDomain(breakerFor(principal(res).merchantId).reset(id));
    res.json({ status: "reset", id });
  }));
  api.get("/health/details", requireDashboard, asyncRoute(async (_req, res) => {
    const state = await dependencies();
    const user = principal(res);
    const systemAdmin = user.kind === "session" && user.role === "system_admin";
    const worker = await (systemAdmin
      ? webhooks.health()
      : webhooks.heartbeats().then((heartbeat) => ({ heartbeat }))).catch(() => null);
    const [deliveries, unresolvedOperations] = await Promise.all([
      webhooks.merchantHealth(user.merchantId), unresolvedCount(pgPool, user.merchantId),
    ]);
    res.json({ ...state, merchant: { unresolvedOperations, deliveries }, worker: { ...worker, status: worker && webhookWorkerFresh(worker.heartbeat) ? "ok" : "degraded" },
      metrics: systemAdmin ? metricsSnapshot() : null });
  }));

  api.get("/v1/chaos/status", requireFaultControl, (_req, res) => { res.json(merchantChaos(principal(res).merchantId)); });
  api.post("/v1/chaos/update", requireFaultControl, (req, res) => {
    const user = principal(res);
    if (!config.enableChaos && !(config.demo && user.kind === "session" && user.role === "demo")) throw new HttpError(403, "chaos_control_forbidden", "Chaos controls are disabled by configuration.");
    const { acquirer, config: changes } = inputObject(req.body, ["acquirer", "config"]);
    const id = gatewayIds.find((gateway) => gateway === acquirer);
    const { latencyMs, failureRate, forceDecline } = inputObject(changes, ["latencyMs", "failureRate", "forceDecline"]);
    if (!id || (latencyMs !== undefined && (typeof latencyMs !== "number" || !Number.isInteger(latencyMs) || latencyMs < 0 || latencyMs > 5000)) ||
        (failureRate !== undefined && (typeof failureRate !== "number" || !Number.isFinite(failureRate) || failureRate < 0 || failureRate > 1)) ||
        (forceDecline !== undefined && typeof forceDecline !== "boolean")) throw invalid("Invalid gateway or chaos settings.");
    const chaosState = updateAcquirerChaos(user.merchantId, id, {
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(failureRate !== undefined ? { failureRate } : {}),
      ...(forceDecline !== undefined ? { forceDecline } : {}),
    });
    res.json({ status: "updated", chaosState });
  });

  api.get("/v1/reconciliation/ledger-integrity", requireDashboard, asyncRoute(async (_req, res) => {
    const result = await runDomain(verifyLedgerIntegrity(db, principal(res).merchantId));
    res.status(result.issueCount === 0 ? 200 : 409).json({
      ...result, status: result.issueCount === 0 ? "healthy" : "mismatch",
      issues: result.issues.map((i) => ({ ...i, totalDebits: i.totalDebits.toString(), totalCredits: i.totalCredits.toString(), delta: i.delta.toString() })),
    });
  }));
  api.post("/v1/reconciliation/run", requireDashboard, asyncRoute(async (req, res) => {
    res.json(await recordReconciliation(pgPool, db, principal(res).merchantId, req.body));
  }));
  api.get("/reconciliation/sample", requireDashboard, asyncRoute(async (req, res) => {
    const currency = queryValue(req.query.currency) ?? "USD";
    if (!isCurrency(currency)) throw invalid("Invalid currency filter.");
    res.json(await simulatedSettlementFeed(db, principal(res).merchantId, currency));
  }));
  api.get("/reconciliation/runs", requireDashboard, asyncRoute(async (req, res) => {
    res.json(await listReconciliationRuns(pgPool, req, principal(res).merchantId));
  }));
  api.get("/reconciliation/runs/:id", requireDashboard, asyncRoute(async (req, res) => {
    res.json(await reconciliationRun(pgPool, principal(res).merchantId, pathId(req.params.id)));
  }));

  api.get("/credentials", requireDashboard, asyncRoute(async (_req, res) => res.json({ credentials: await auth.listKeys(principal(res).merchantId) })));
  api.post("/credentials", requireDashboard, asyncRoute(async (req, res) => {
    const { label, scope } = inputObject(req.body, ["label", "scope"]);
    if (typeof label !== "string" || !label.trim() || label.trim().length > 80 || /[\x00-\x1f\x7f]/.test(label) || !validApiScope(scope)) {
      throw invalid("Provide a label of 1–80 characters and a supported scope.");
    }
    const user = principal(res);
    // A sandbox credential must not outlive its sandbox.
    const expiresAt = user.kind === "session" && user.role === "demo" ? user.expiresAt : null;
    res.status(201).json(await auth.createKey(user.merchantId, label.trim(), scope, expiresAt));
  }));
  api.delete("/credentials/:id", requireDashboard, asyncRoute(async (req, res) => {
    const id = req.params.id ?? "";
    if (!uuidPattern.test(id)) throw invalid("Invalid credential identifier.");
    if (!await auth.revokeKey(principal(res).merchantId, id)) throw missing("Credential");
    res.status(204).end();
  }));

  api.get("/webhooks/endpoints", requireDashboard, asyncRoute(async (_req, res) =>
    res.json({ endpoints: await webhooks.listEndpoints(principal(res).merchantId) })));
  api.post("/webhooks/endpoints", requireDashboard, asyncRoute(async (req, res) => {
    const { url } = inputObject(req.body, ["url"]);
    if (typeof url !== "string" || url.length > 2048) throw invalid("Provide a webhook endpoint URL.");
    const user = principal(res);
    if (user.kind === "session" && user.role === "demo") {
      // Anonymous visitors cannot make this server call arbitrary hosts.
      if (!DEMO_RECEIVERS.some((value) => value === url)) throw new HttpError(403, "demo_receiver_required", "Demo sandboxes can only use the built-in webhook receivers.");
      if ((await webhooks.listEndpoints(user.merchantId)).length >= demoEndpointLimit) {
        throw new HttpError(409, "demo_endpoint_limit", `Demo sandboxes are limited to ${demoEndpointLimit} webhook endpoints.`);
      }
    }
    res.status(201).json(await webhooks.createEndpoint(user.merchantId, url));
  }));
  api.patch("/webhooks/endpoints/:id", requireDashboard, asyncRoute(async (req, res) => {
    const { active } = inputObject(req.body, ["active"]);
    if (typeof active !== "boolean") throw invalid("Active must be a boolean.");
    const endpoint = await webhooks.setEndpointActive(principal(res).merchantId, pathId(req.params.id), active);
    if (!endpoint) throw missing("Webhook endpoint");
    res.json(endpoint);
  }));
  api.get("/webhooks/deliveries", requireDashboard, asyncRoute(async (req, res) => {
    const { limit, offset } = pagination(req);
    const filter = queryValue(req.query.status);
    const status = WEBHOOK_DELIVERY_STATUSES.find((value) => value === filter);
    if (filter && !status) throw invalid("Invalid delivery status.");
    const { merchantId } = principal(res);
    const [deliveries, total] = await Promise.all([
      webhooks.listDeliveries(merchantId, { limit, offset, ...(status ? { status } : {}) }), webhooks.countDeliveries(merchantId, status),
    ]);
    res.json({ deliveries, total });
  }));
  api.get("/webhooks/deliveries/:id", requireDashboard, asyncRoute(async (req, res) => {
    const id = deliveryId(req.params.id);
    const delivery = await webhooks.getDelivery(principal(res).merchantId, id);
    if (!delivery) throw missing("Webhook delivery");
    res.json(delivery);
  }));
  const redeliver = (attempt: (merchantId: string, id: string) => Promise<ReplayResult>) => asyncRoute(async (req, res) => {
    const result = await attempt(principal(res).merchantId, deliveryId(req.params.id));
    if (result === "not_found") throw missing("Webhook delivery");
    if (result === "not_replayable") throw new HttpError(409, "delivery_not_replayable", "This delivery cannot be sent again in its current state.");
    res.status(202).json({ status: result });
  });
  api.post("/webhooks/deliveries/:id/replay", requireDashboard, redeliver(webhooks.replayDelivery));
  api.post("/webhooks/deliveries/:id/retry", requireDashboard, redeliver(webhooks.retryDelivery));

  app.use((_req, _res, next) => next(missing("Route")));
  app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(error);
    const response = publicError(error);
    const requestId = res.get("X-Request-Id");
    if (response.status >= 500) console.error(JSON.stringify({ event: "request_failed", requestId, method: req.method, status: response.status, code: response.code }));
    res.status(response.status).json({ error: response.code, code: response.code, message: response.message, requestId, ...response.details });
  });
  return app;
}

function deliveryId(value: string | undefined) {
  if (!value || !/^[1-9]\d{0,18}$/.test(value) || BigInt(value) > 9_223_372_036_854_775_807n) throw invalid("Invalid delivery identifier.");
  return value;
}
