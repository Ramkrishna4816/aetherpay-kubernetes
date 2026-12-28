import express from "express";
import { verifyWebhookSignature } from "../webhook/signer.js";

const app = express();
const port = Number(process.env.MERCHANT_WEBHOOK_PORT ?? 4001);
const secret = process.env.MERCHANT_WEBHOOK_SECRET;
if (!secret) throw new Error("Set MERCHANT_WEBHOOK_SECRET to the endpoint signing secret shown by AetherPay.");
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid MERCHANT_WEBHOOK_PORT.");

app.post("/api/webhook", express.text({ type: "application/json", limit: "16kb" }), (req, res) => {
  const signatureHeader = req.get("x-aether-signature");
  if (typeof req.body !== "string" || !signatureHeader ||
      !verifyWebhookSignature({ payload: req.body, signatureHeader, secret })) {
    return res.status(400).json({ error: "Invalid webhook signature." });
  }

  try {
    const event = JSON.parse(req.body) as { id?: string; event?: string };
    if (!event.id || !event.event || event.id !== req.get("x-aether-event-id")) {
      return res.status(400).json({ error: "Invalid webhook event." });
    }
    console.log(`[Merchant Listener] Verified ${event.event} (${event.id}).`);
    return res.status(200).json({ received: true });
  } catch {
    return res.status(400).json({ error: "Invalid webhook event." });
  }
});

app.listen(port, "127.0.0.1", () => {
  console.log(`[Merchant Listener] Listening on http://127.0.0.1:${port}/api/webhook`);
});
