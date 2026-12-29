import express, { type Express, type RequestHandler } from "express";
import type { WebhookService } from "./lifecycle.js";
import { demoReceiverPath } from "./transport.js";

type Receiver = Pick<WebhookService, "receiveDemo">;
const proxyHeaders = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"];

/**
 * The built-in demo receiver. Its address is not treated as a secret or as protection: every request
 * needs a valid signature for a delivery that is in progress.
 */
export function registerDemoReceiver(app: Express, webhooks: Receiver) {
  // The worker connects directly. A forwarding header means the request came through a public proxy.
  const direct: RequestHandler = (req, res, next) => {
    if (proxyHeaders.some((name) => req.headers[name] !== undefined)) return void res.status(404).end();
    next();
  };
  app.post(`${demoReceiverPath}:endpointId`, direct, express.text({ type: "application/json", limit: "64kb" }), (req, res, next) => {
    const eventId = req.header("X-Aether-Event-Id");
    const signature = req.header("X-Aether-Signature");
    const endpointId = req.params.endpointId ?? "";
    if (typeof req.body !== "string" || !signature || !eventId || eventId.length > 80 || endpointId.length > 80) return void res.status(400).end();
    webhooks.receiveDemo(endpointId, eventId, signature, req.body).then((status) => { res.status(status).end(); }).catch(next);
  });
}

/** Serve only the receiver, for a loopback listener that the public port never exposes. */
export function createDemoReceiver(webhooks: Receiver) {
  const app = express();
  app.disable("x-powered-by");
  registerDemoReceiver(app, webhooks);
  app.use((_req, res) => { res.status(404).end(); });
  app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(error);
    const tooLarge = typeof error === "object" && error !== null && "type" in error && error.type === "entity.too.large";
    // Never log the request: its body and headers belong to a merchant.
    if (!tooLarge) console.error(JSON.stringify({ event: "demo_receiver_failed" }));
    res.status(tooLarge ? 413 : 500).end();
  });
  return app;
}
