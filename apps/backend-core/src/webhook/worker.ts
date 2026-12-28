import { setTimeout as sleep } from "node:timers/promises";
import type { WebhookService } from "./lifecycle.js";

export const startWebhookWorker = (service: Pick<WebhookService, "publishBatch" | "deliverNext" | "heartbeat">, options: {
  pollMs?: number;
  onError?: (task: "publisher" | "delivery") => void;
} = {}) => {
  const stopping = new AbortController();
  const pollMs = options.pollMs ?? 1000;
  const onError = options.onError ?? (task => console.error(`[AetherPay] Webhook ${task} worker error; will retry.`));

  const run = async (task: "publisher" | "delivery", work: () => Promise<boolean>) => {
    let nextHeartbeat = 0;
    while (!stopping.signal.aborted) {
      try {
        const processed = await work();
        const now = Date.now();
        if (now >= nextHeartbeat) {
          await service.heartbeat(task);
          nextHeartbeat = now + 5_000;
        }
        if (processed) continue;
      } catch {
        onError(task);
      }
      try { await sleep(pollMs, undefined, { signal: stopping.signal }); } catch { return; }
    }
  };

  const workers = Promise.all([
    run("publisher", async () => (await service.publishBatch()) > 0),
    run("delivery", service.deliverNext),
  ]);
  return {
    stop: async () => {
      stopping.abort();
      await workers;
    },
  };
};
