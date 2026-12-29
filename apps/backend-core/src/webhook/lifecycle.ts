import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { verifyWebhookSignature } from "./signer.js";
import { canonicalDemoEndpoint, demoReceiverPath, sendWebhook, validateWebhookEndpoint, WebhookEndpointError } from "./transport.js";

export { WebhookEndpointError } from "./transport.js";
export { startWebhookWorker } from "./worker.js";

export const WEBHOOK_DELIVERY_STATUSES = ["pending", "sending", "delivered", "dead_letter"] as const;
export type WebhookDeliveryStatus = typeof WEBHOOK_DELIVERY_STATUSES[number];

/** Behaviours of the built-in receiver. Each one still performs a real signed HTTP delivery. */
export const DEMO_RECEIVERS = ["demo-receiver:healthy", "demo-receiver:recovering", "demo-receiver:rejecting"] as const;
const isDemoReceiver = (url: string) => DEMO_RECEIVERS.some(value => value === url);

export type ReplayResult = "queued" | "not_found" | "not_replayable";
type WorkerTask = "publisher" | "delivery";

export const webhookWorkerFresh = (heartbeat: Record<WorkerTask, Date | null>) =>
  Object.values(heartbeat).every((time) => time !== null && Date.now() - time.getTime() < 30_000);

interface EndpointRow {
  id: string;
  endpoint_url: string;
  active: boolean;
  created_at: Date;
}

interface DeliveryRow {
  id: string;
  event_id: string;
  event_type: string;
  endpoint_id: string;
  endpoint_url: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  last_status_code: number | null;
  last_error: string | null;
  delivered_at: Date | null;
  next_attempt_at: Date;
  updated_at: Date;
}

interface AttemptRow {
  attempt_number: number;
  started_at: Date;
  finished_at: Date | null;
  http_status: number | null;
  outcome: string | null;
}

interface ClaimedRow {
  id: string;
  status: WebhookDeliveryStatus;
  event_id: string;
  event_type: string;
  payload_json: string;
  endpoint_id: string;
  endpoint_url: string;
  secret: string;
  active: boolean;
  attempt_in_cycle: number;
}

const endpointView = (row: EndpointRow) => ({
  id: row.id,
  url: row.endpoint_url,
  active: row.active,
  createdAt: row.created_at,
});

const deliveryView = (row: DeliveryRow) => ({
  id: row.id,
  eventId: row.event_id,
  eventType: row.event_type,
  endpointId: row.endpoint_id,
  endpointUrl: row.endpoint_url,
  status: row.status,
  attempts: row.attempts,
  lastStatusCode: row.last_status_code,
  lastError: row.last_error,
  deliveredAt: row.delivered_at,
  nextAttemptAt: row.status === "pending" ? row.next_attempt_at : null,
  updatedAt: row.updated_at,
});

const deliverySelect = `
  SELECT d.id::text, d.event_id, e.event_type, d.endpoint_id, w.endpoint_url, d.status,
         d.attempts, d.last_status_code, d.last_error, d.delivered_at, d.next_attempt_at, d.updated_at
  FROM webhook_deliveries d
  JOIN webhook_endpoints w ON w.id = d.endpoint_id
  JOIN payment_events e ON e.id = d.event_id
  JOIN payment_intents p ON p.id = e.intent_id AND p.merchant_id = w.merchant_id
`;

const encryptedVersion = "aether:aes256gcm:v1";
const encryptSecret = (endpointId: string, secret: string, key: Buffer) => {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(endpointId));
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return [encryptedVersion, nonce.toString("hex"), cipher.getAuthTag().toString("hex"), ciphertext.toString("hex")].join(".");
};

const decryptSecret = (endpointId: string, secret: string, key: Buffer) => {
  const [version, nonce, tag, ciphertext] = secret.split(".");
  if (version !== encryptedVersion || !nonce || !tag || !ciphertext) throw new Error("Invalid encrypted signing secret");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(nonce, "hex"));
  decipher.setAAD(Buffer.from(endpointId));
  decipher.setAuthTag(Buffer.from(tag, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "hex")), decipher.final()]).toString("utf8");
};

interface AttemptResult {
  outcome: string;
  success?: boolean;
  retryable?: boolean;
  httpStatus?: number;
}

export interface WebhookServiceOptions {
  encryptionKey?: string;
  demoEndpoint?: string;
  receiverOrigin?: string;
  timeoutMs?: number;
  initialRetryMs?: number;
  maxAttempts?: number;
  leaseMs?: number;
  send?: typeof sendWebhook;
}

export const createWebhookService = (pool: Pool, options: WebhookServiceOptions = {}) => {
  const demoEndpoint = options.demoEndpoint ? canonicalDemoEndpoint(options.demoEndpoint) : undefined;
  const encryptionKey = options.encryptionKey;
  if (encryptionKey !== undefined && !/^[\da-f]{64}$/i.test(encryptionKey)) throw new Error("WEBHOOK_ENCRYPTION_KEY must be 64 hexadecimal characters.");
  const requireKey = () => {
    if (!encryptionKey) throw new Error("WEBHOOK_ENCRYPTION_KEY is required to use webhook endpoints.");
    return Buffer.from(encryptionKey, "hex");
  };
  const { receiverOrigin } = options;
  const send = options.send ?? sendWebhook;
  const timeoutMs = options.timeoutMs ?? 8000;
  const maxAttempts = options.maxAttempts ?? 8;
  const initialRetryMs = options.initialRetryMs ?? 15_000;
  const leaseMs = options.leaseMs ?? 30_000;
  if (leaseMs <= timeoutMs) throw new Error("Webhook lease must exceed the request timeout.");

  const prepare = async () => {
    const endpoints = await pool.query<{ id: string; secret: string }>("SELECT id, secret FROM webhook_endpoints");
    if (endpoints.rows.length === 0) return;
    const encryptedPrefix = `${encryptedVersion}.`;
    const key = requireKey();

    // Refuse to start with a mismatched key before touching any older credentials.
    for (const row of endpoints.rows) {
      if (!row.secret.startsWith(encryptedPrefix)) continue;
      try {
        decryptSecret(row.id, row.secret, key);
      } catch {
        throw new Error("WEBHOOK_ENCRYPTION_KEY cannot unlock the stored webhook signing secrets.");
      }
    }
    for (const row of endpoints.rows) {
      if (row.secret.startsWith(encryptedPrefix)) continue;
      await pool.query("UPDATE webhook_endpoints SET secret = $1 WHERE id = $2 AND secret = $3", [
        encryptSecret(row.id, row.secret, key), row.id, row.secret,
      ]);
    }
  };

  const publishBatch = async (limit = 100): Promise<number> => {
    // Fan-out and outbox acknowledgement commit together. Another publisher can claim other rows.
    const result = await pool.query(`
      WITH pending AS MATERIALIZED (
        SELECT e.id, p.merchant_id, e.created_at
        FROM payment_events e JOIN payment_intents p ON p.id = e.intent_id
        WHERE e.published_at IS NULL ORDER BY e.created_at, e.id
        LIMIT $1 FOR UPDATE OF e SKIP LOCKED
      ), queued AS (
        INSERT INTO webhook_deliveries (event_id, endpoint_id, status)
        SELECT p.id, w.id, 'pending'
        FROM pending p JOIN webhook_endpoints w ON w.merchant_id = p.merchant_id
        WHERE w.active AND w.created_at <= p.created_at
        ON CONFLICT (event_id, endpoint_id) DO NOTHING
      )
      UPDATE payment_events e SET published_at = NOW() FROM pending p WHERE e.id = p.id
    `, [limit]);
    return result.rowCount ?? 0;
  };

  const attemptDelivery = async (row: ClaimedRow): Promise<AttemptResult> => {
    if (!row.active) return { outcome: "ENDPOINT_DISABLED" };
    let data: unknown;
    try { data = JSON.parse(row.payload_json); } catch { return { outcome: "INVALID_EVENT" }; }
    if (!data || typeof data !== "object" || Array.isArray(data)) return { outcome: "INVALID_EVENT" };
    let secret: string;
    try { secret = decryptSecret(row.endpoint_id, row.secret, requireKey()); } catch { return { outcome: "SIGNING_KEY_UNAVAILABLE" }; }
    const builtIn = receiverOrigin && isDemoReceiver(row.endpoint_url);
    try {
      const httpStatus = await send({
        endpoint: builtIn ? receiverOrigin + demoReceiverPath + row.endpoint_id : row.endpoint_url,
        ...(builtIn ? { receiverOrigin } : {}),
        eventId: row.event_id,
        body: JSON.stringify({ id: row.event_id, event: row.event_type, data }),
        secret, timeoutMs, ...(demoEndpoint ? { demoEndpoint } : {}),
      });
      if (httpStatus >= 200 && httpStatus < 300) return { outcome: "DELIVERED", success: true, httpStatus };
      if (httpStatus === 408 || httpStatus === 425 || httpStatus === 429 || httpStatus >= 500) {
        return { outcome: "HTTP_RETRYABLE", retryable: true, httpStatus };
      }
      return { outcome: "HTTP_REJECTED", httpStatus };
    } catch (error) {
      if (error instanceof WebhookEndpointError) return { outcome: "ENDPOINT_INVALID" };
      const timeout = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
      return { outcome: timeout ? "TIMEOUT" : "NETWORK_ERROR", retryable: true };
    }
  };

  const deliverNext = async (): Promise<boolean> => {
    const token = randomUUID();
    // Claim, close any abandoned attempt, and record the new attempt in a single commit.
    const claimed = await pool.query<ClaimedRow>(`
      WITH candidate AS MATERIALIZED (
        SELECT id, status, attempts, attempt_in_cycle FROM webhook_deliveries
        WHERE (status = 'pending' AND next_attempt_at <= NOW())
           OR (status = 'sending' AND lease_until <= NOW())
        ORDER BY CASE WHEN status = 'sending' THEN lease_until ELSE next_attempt_at END, id
        LIMIT 1 FOR UPDATE SKIP LOCKED
      ), abandoned AS (
        UPDATE webhook_delivery_attempts a SET finished_at = NOW(), outcome = 'LEASE_EXPIRED'
        FROM candidate c
        WHERE c.status = 'sending' AND a.delivery_id = c.id AND a.attempt_number = c.attempts
      ), claimed AS (
        UPDATE webhook_deliveries d SET
          status = CASE WHEN c.attempt_in_cycle >= $3 THEN 'dead_letter' ELSE 'sending' END,
          lease_token = CASE WHEN c.attempt_in_cycle < $3 THEN $1::uuid END,
          lease_until = CASE WHEN c.attempt_in_cycle < $3 THEN NOW() + $2::integer * INTERVAL '1 millisecond' END,
          attempts = d.attempts + CASE WHEN c.attempt_in_cycle < $3 THEN 1 ELSE 0 END,
          attempt_in_cycle = c.attempt_in_cycle + CASE WHEN c.attempt_in_cycle < $3 THEN 1 ELSE 0 END,
          last_status_code = CASE WHEN c.status = 'sending' THEN NULL ELSE d.last_status_code END,
          last_error = CASE WHEN c.status = 'sending' THEN 'LEASE_EXPIRED' ELSE d.last_error END,
          updated_at = NOW()
        FROM candidate c WHERE d.id = c.id RETURNING d.*
      ), started AS (
        INSERT INTO webhook_delivery_attempts (delivery_id, attempt_number)
        SELECT id, attempts FROM claimed WHERE status = 'sending'
      )
      SELECT c.id::text, c.status, c.event_id, c.endpoint_id, c.attempt_in_cycle,
             e.event_type, e.payload_json, w.endpoint_url, w.secret, w.active AND p.merchant_id = w.merchant_id AS active
      FROM claimed c
      JOIN payment_events e ON e.id = c.event_id
      JOIN payment_intents p ON p.id = e.intent_id
      JOIN webhook_endpoints w ON w.id = c.endpoint_id
    `, [token, leaseMs, maxAttempts]);
    const row = claimed.rows[0];
    if (!row) return false;
    if (row.status === "dead_letter") return true;

    const attempt = await attemptDelivery(row);
    const willRetry = attempt.retryable && row.attempt_in_cycle < maxAttempts;
    const status = attempt.success ? "delivered" : willRetry ? "pending" : "dead_letter";
    const retryMs = Math.min(initialRetryMs * 2 ** (row.attempt_in_cycle - 1), 6 * 60 * 60 * 1000);
    // A worker whose lease was replaced cannot overwrite the newer attempt.
    await pool.query(`
      WITH finished AS (
        UPDATE webhook_deliveries SET
          status = $3::text, lease_token = NULL, lease_until = NULL, last_status_code = $4, last_error = $5,
          delivered_at = CASE WHEN $3::text = 'delivered' THEN NOW() ELSE NULL END,
          next_attempt_at = NOW() + $6::integer * INTERVAL '1 millisecond', updated_at = NOW()
        WHERE id = $1 AND lease_token = $2 AND status = 'sending' RETURNING id, attempts
      )
      UPDATE webhook_delivery_attempts a SET finished_at = NOW(), http_status = $4, outcome = $7
      FROM finished f WHERE a.delivery_id = f.id AND a.attempt_number = f.attempts
    `, [row.id, token, status, attempt.httpStatus ?? null, attempt.success ? null : attempt.outcome, retryMs, attempt.outcome]);
    return true;
  };

  const heartbeats = async () => {
    const result = await pool.query<{ task: WorkerTask; checked_at: Date }>(
      "SELECT task, checked_at FROM webhook_worker_heartbeats"
    );
    const heartbeat = { publisher: null as Date | null, delivery: null as Date | null };
    for (const row of result.rows) heartbeat[row.task] = row.checked_at;
    return heartbeat;
  };

  const insertEndpoint = async (client: Pool | PoolClient, merchantId: string, endpointUrl: string, createdAt: Date | null = null) => {
    const signingSecret = `whsec_${randomBytes(32).toString("base64url")}`;
    const id = `whe_${randomUUID().replaceAll("-", "")}`;
    const result = await client.query<EndpointRow>(`
      INSERT INTO webhook_endpoints (id, merchant_id, endpoint_url, secret, created_at)
      VALUES ($1, $2, $3, $4, COALESCE($5, NOW())) RETURNING id, endpoint_url, active, created_at
    `, [id, merchantId, endpointUrl, encryptSecret(id, signingSecret, requireKey()), createdAt]);
    return { ...endpointView(result.rows[0]!), signingSecret };
  };

  return {
    prepare,
    insertEndpoint,
    /**
     * The built-in receiver verifies the signature exactly as a merchant server would, then checks that
     * the event matches and that this delivery is in progress. A captured request is useless afterwards.
     */
    receiveDemo: async (endpointId: string, eventId: string, signatureHeader: string, payload: string): Promise<number> => {
      const { rows: [row] } = await pool.query<{ endpoint_url: string; secret: string; attempt: number; event_type: string; in_progress: boolean }>(`
        SELECT w.endpoint_url, w.secret, d.attempts AS attempt, e.event_type,
               d.status = 'sending' AND d.lease_until > NOW() AS in_progress
        FROM webhook_endpoints w
        JOIN webhook_deliveries d ON d.endpoint_id = w.id AND d.event_id = $2
        JOIN payment_events e ON e.id = d.event_id WHERE w.id = $1
      `, [endpointId, eventId]);
      if (!row || !isDemoReceiver(row.endpoint_url)) return 404;
      if (!verifyWebhookSignature({ payload, signatureHeader, secret: decryptSecret(endpointId, row.secret, requireKey()) })) return 401;
      let event: unknown;
      try { event = JSON.parse(payload); } catch { return 400; }
      if (typeof event !== "object" || event === null || !("id" in event) || event.id !== eventId || !("event" in event) || event.event !== row.event_type ||
          !("data" in event) || typeof event.data !== "object" || event.data === null || Array.isArray(event.data)) return 400;
      if (!row.in_progress) return 409;
      if (row.attempt === 1 && row.endpoint_url === "demo-receiver:recovering") return 503;
      if (row.attempt === 1 && row.endpoint_url === "demo-receiver:rejecting") return 422;
      return 200;
    },
    merchantHealth: async (merchantId: string) => {
      const { rows } = await pool.query<{ status: WebhookDeliveryStatus; count: number }>(`
        SELECT d.status, COUNT(*)::int AS count FROM webhook_deliveries d
        JOIN webhook_endpoints w ON w.id = d.endpoint_id WHERE w.merchant_id = $1 GROUP BY d.status
      `, [merchantId]);
      const statuses = { pending: 0, sending: 0, delivered: 0, dead_letter: 0 };
      for (const row of rows) statuses[row.status] = row.count;
      return statuses;
    },
    publishBatch,
    deliverNext,
    heartbeats,
    heartbeat: async (task: WorkerTask) => {
      await pool.query(`
        INSERT INTO webhook_worker_heartbeats (task, checked_at) VALUES ($1, NOW())
        ON CONFLICT (task) DO UPDATE SET checked_at = EXCLUDED.checked_at
      `, [task]);
    },
    health: async () => {
      const [counts, outbox, failedAttempts, heartbeat] = await Promise.all([
        pool.query<{ status: WebhookDeliveryStatus; count: number }>("SELECT status, COUNT(*)::int FROM webhook_deliveries GROUP BY status"),
        pool.query<{ count: number }>("SELECT COUNT(*)::int FROM payment_events WHERE published_at IS NULL"),
        pool.query<{ count: number }>("SELECT COUNT(*)::int FROM webhook_delivery_attempts WHERE outcome IS NOT NULL AND outcome <> 'DELIVERED'"),
        heartbeats(),
      ]);
      const statuses = { pending: 0, sending: 0, delivered: 0, dead_letter: 0 };
      for (const row of counts.rows) statuses[row.status] = row.count;
      return { ...statuses, outboxPending: outbox.rows[0]?.count ?? 0, attemptFailures: failedAttempts.rows[0]?.count ?? 0, heartbeat };
    },
    listEndpoints: async (merchantId: string) => {
      const result = await pool.query<EndpointRow>(`
        SELECT id, endpoint_url, active, created_at FROM webhook_endpoints
        WHERE merchant_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100
      `, [merchantId]);
      return result.rows.map(endpointView);
    },
    createEndpoint: async (merchantId: string, url: string) => {
      const endpointUrl = receiverOrigin && isDemoReceiver(url) ? url : await validateWebhookEndpoint(url, demoEndpoint);
      return insertEndpoint(pool, merchantId, endpointUrl);
    },
    setEndpointActive: async (merchantId: string, id: string, active: boolean) => {
      const result = await pool.query<EndpointRow>(`
        UPDATE webhook_endpoints SET active = $3 WHERE merchant_id = $1 AND id = $2
        RETURNING id, endpoint_url, active, created_at
      `, [merchantId, id, active]);
      return result.rows[0] ? endpointView(result.rows[0]) : null;
    },
    listDeliveries: async (merchantId: string, options: { status?: WebhookDeliveryStatus; limit?: number; offset?: number } = {}) => {
      const result = await pool.query<DeliveryRow>(`
        ${deliverySelect} WHERE w.merchant_id = $1 AND ($2::text IS NULL OR d.status = $2)
        ORDER BY d.id DESC LIMIT $3 OFFSET $4
      `, [merchantId, options.status ?? null, Math.min(Math.max(options.limit ?? 50, 1), 100), options.offset ?? 0]);
      return result.rows.map(deliveryView);
    },
    countDeliveries: async (merchantId: string, status?: WebhookDeliveryStatus) => {
      const { rows } = await pool.query<{ total: number }>(`
        SELECT COUNT(*)::int AS total FROM webhook_deliveries d JOIN webhook_endpoints w ON w.id = d.endpoint_id
        WHERE w.merchant_id = $1 AND ($2::text IS NULL OR d.status = $2)
      `, [merchantId, status ?? null]);
      return rows[0]?.total ?? 0;
    },
    getDelivery: async (merchantId: string, id: string) => {
      const result = await pool.query<DeliveryRow>(`${deliverySelect} WHERE w.merchant_id = $1 AND d.id = $2`, [merchantId, id]);
      const row = result.rows[0];
      if (!row) return null;
      const history = await pool.query<AttemptRow>(`
        SELECT attempt_number, started_at, finished_at, http_status, outcome
        FROM webhook_delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_number DESC LIMIT 100
      `, [id]);
      return {
        ...deliveryView(row),
        history: history.rows.map(attempt => ({
          attemptNumber: attempt.attempt_number, startedAt: attempt.started_at,
          finishedAt: attempt.finished_at, httpStatus: attempt.http_status, outcome: attempt.outcome,
        })),
      };
    },
    replayDelivery: async (merchantId: string, id: string): Promise<ReplayResult> => {
      const result = await pool.query(`
        UPDATE webhook_deliveries d SET status = 'pending', attempt_in_cycle = 0, next_attempt_at = NOW(),
          delivered_at = NULL, updated_at = NOW()
        FROM webhook_endpoints w, payment_events e, payment_intents p
        WHERE d.id = $2 AND d.endpoint_id = w.id AND w.merchant_id = $1 AND w.active AND d.status IN ('dead_letter', 'delivered')
          AND e.id = d.event_id AND p.id = e.intent_id AND p.merchant_id = w.merchant_id
      `, [merchantId, id]);
      if (result.rowCount) return "queued";
      const existing = await pool.query(`${deliverySelect} WHERE w.merchant_id = $1 AND d.id = $2`, [merchantId, id]);
      return existing.rowCount ? "not_replayable" : "not_found";
    },
    /** Bring a scheduled retry forward without resetting its attempt budget. */
    retryDelivery: async (merchantId: string, id: string): Promise<ReplayResult> => {
      const { rows } = await pool.query<{ retried: boolean }>(`
        WITH owned AS (
          SELECT d.id FROM webhook_deliveries d JOIN webhook_endpoints w ON w.id = d.endpoint_id
          WHERE w.merchant_id = $1 AND d.id = $2
        ), retried AS (
          UPDATE webhook_deliveries d SET next_attempt_at = NOW(), updated_at = NOW()
          FROM owned WHERE d.id = owned.id AND d.status = 'pending' RETURNING d.id
        )
        SELECT EXISTS (SELECT 1 FROM retried) AS retried FROM owned
      `, [merchantId, id]);
      return rows[0] ? rows[0].retried ? "queued" : "not_replayable" : "not_found";
    },
  };
};

export type WebhookService = ReturnType<typeof createWebhookService>;
