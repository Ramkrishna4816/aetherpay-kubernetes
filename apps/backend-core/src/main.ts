import { createServer as createHttpServer, type Server } from "node:http";
import { loadRuntimeConfig } from "./infra/runtimeConfig.js";

async function bootstrap() {
  const config = loadRuntimeConfig();
  const { pgPool, redisClient, drainerRedisClient } = await import("./infra/clients.js");
  const { createServer, dependencyStatus } = await import("./api/server.js");
  const { createWebhookService, startWebhookWorker, webhookWorkerFresh } = await import("./webhook/lifecycle.js");
  const { createDemoReceiver } = await import("./webhook/receiver.js");
  const { shareCheck } = await import("./api/health.js");
  const { initDatabase } = await import("./infra/initDb.js");

  if (process.env.NODE_ENV !== "production") await initDatabase(pgPool);
  if (config.role === "worker") {
    await pgPool.query("SELECT 1 FROM webhook_worker_heartbeats LIMIT 1");
  } else if ((await dependencyStatus()).status !== "ok") {
    throw new Error("Dependency startup check failed.");
  }
  const webhooks = createWebhookService(pgPool, config.webhookOptions);
  await webhooks.prepare();
  // Listens before the worker starts, and only on loopback, so neither the internet nor other hosts can reach it.
  const receiver = config.demoReceiver === "private" ? createHttpServer(createDemoReceiver(webhooks)) : undefined;
  if (receiver) await listen(receiver, config.demoReceiverPort);
  const heartbeats = shareCheck(webhooks.heartbeats, { ttlMs: 2000 });
  const worker = config.role !== "api" ? startWebhookWorker(webhooks) : undefined;
  let stopping = false;
  const server = config.role === "worker"
    ? createHttpServer((req, res) => {
      if (req.method === "GET" && req.url === "/live") {
        res.writeHead(200).end();
        return;
      }
      if (req.method !== "GET" || req.url !== "/ready") {
        res.writeHead(404).end();
        return;
      }
      void heartbeats().then((heartbeat) => {
        res.writeHead(!stopping && webhookWorkerFresh(heartbeat) ? 200 : 503).end();
      }).catch(() => res.writeHead(503).end());
    })
    : createHttpServer(createServer(config));
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  async function shutdown(exitCode: number) {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      process.exit(1);
    }, 20_000);
    deadline.unref();
    try {
      await Promise.all([closeServer(server), worker?.stop()]);
      // The worker has finished its last delivery by now.
      if (receiver) await closeServer(receiver);
      drainerRedisClient.disconnect();
      const closeRedis = redisClient.status === "ready" ? redisClient.quit() : redisClient.disconnect();
      await Promise.all([pgPool.end(), Promise.resolve(closeRedis).catch(() => redisClient.disconnect())]);
      process.exitCode = exitCode;
      console.log(JSON.stringify({ event: "shutdown", role: config.role, exitCode }));
    } finally {
      clearTimeout(deadline);
    }
  }

  process.once("SIGINT", () => { void shutdown(0).catch(() => process.exit(1)); });
  process.once("SIGTERM", () => { void shutdown(0).catch(() => process.exit(1)); });
  server.once("error", () => {
    console.error(JSON.stringify({ event: "listen_failed", role: config.role, port: config.port }));
    void shutdown(1).catch(() => process.exit(1));
  });
  server.listen(config.port, config.host, () => {
    console.log(JSON.stringify({ event: "listening", role: config.role, port: config.port }));
  });
}

function listen(server: Server, port: number) {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
}

function closeServer(server: Server) {
  if (!server.listening) return Promise.resolve();
  return new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

bootstrap().catch(() => {
  console.error(JSON.stringify({ event: "startup_failed", message: "Check environment configuration, database migrations and dependency availability." }));
  process.exit(1);
});
