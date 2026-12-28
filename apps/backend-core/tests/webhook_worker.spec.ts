import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { startWebhookWorker } from "../src/webhook/worker.js";

it("recovers polling after a transient error and waits for delivery acknowledgement during shutdown", async () => {
  let completeDelivery!: (processed: boolean) => void;
  const deliveryAttempt = new Promise<boolean>(resolve => { completeDelivery = resolve; });
  const service = {
    publishBatch: vi.fn<() => Promise<number>>().mockRejectedValueOnce(new Error("temporary database error")).mockResolvedValue(0),
    deliverNext: vi.fn(() => deliveryAttempt),
    heartbeat: vi.fn(async () => {}),
  };
  const onError = vi.fn();
  const worker = startWebhookWorker(service, { pollMs: 10, onError });
  try {
    await vi.waitFor(() => expect(service.heartbeat).toHaveBeenCalledWith("publisher"));
    expect(onError).toHaveBeenCalledWith("publisher");
    expect(service.deliverNext).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stoppedWorker = worker.stop().then(() => { stopped = true; });
    await delay(10);
    expect(stopped).toBe(false);
    completeDelivery(true);
    await stoppedWorker;
    expect(service.heartbeat).toHaveBeenCalledWith("delivery");
    expect(service.deliverNext).toHaveBeenCalledTimes(1);
  } finally {
    completeDelivery(false);
    await worker.stop();
  }
});
