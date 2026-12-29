import type { Pool } from "pg";
import { sandboxPrefix } from "../api/auth.js";
import { sandboxLockId } from "./sandbox.js";

/** The daily limit counts sandboxes opened in the last 24 hours, so those records must always survive. */
export const minimumRetentionDays = 1;

const steps = [
  ["webhook_delivery_attempts", "USING webhook_deliveries d, webhook_endpoints w, targets t WHERE x.delivery_id=d.id AND d.endpoint_id=w.id AND w.merchant_id=t.merchant_id"],
  ["webhook_deliveries", "USING webhook_endpoints w, targets t WHERE x.endpoint_id=w.id AND w.merchant_id=t.merchant_id"],
  ["payment_events", "USING payment_intents p, targets t WHERE x.intent_id=p.id AND p.merchant_id=t.merchant_id"],
  ["posting_lines", "USING journal_transactions j, payment_intents p, targets t WHERE x.transaction_id=j.id AND j.intent_id=p.id AND p.merchant_id=t.merchant_id"],
  ["journal_transactions", "USING payment_intents p, targets t WHERE x.intent_id=p.id AND p.merchant_id=t.merchant_id"],
  ...["gateway_execution_logs", "payment_operations", "payment_intents", "reconciliation_runs", "webhook_endpoints", "merchant_api_keys", "dashboard_users", "demo_sandboxes"]
    .map((table) => [table, "USING targets t WHERE x.merchant_id=t.merchant_id"] as const),
] as const;

/**
 * Remove expired demo sandboxes. Only an operator runs this, with the database owner's account.
 * The application's own role cannot, because the ledger is append-only for it.
 */
export async function cleanupSandboxes(pool: Pool, options: { retentionDays: number; confirm: boolean }) {
  const { retentionDays, confirm } = options;
  if (!Number.isInteger(retentionDays) || retentionDays < minimumRetentionDays || retentionDays > 3650) {
    throw new Error(`Keep expired sandboxes for a whole number of days, at least ${minimumRetentionDays}.`);
  }
  const client = await pool.connect();
  const removed: Record<string, number> = {};
  let sandboxes = 0;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout='10s'");
    // The same lock as opening a sandbox.
    await client.query("SELECT pg_advisory_xact_lock($1)", [sandboxLockId]);
    // Both conditions must hold: a recorded sandbox, and the reserved prefix that no real merchant can use.
    await client.query("CREATE TEMP TABLE targets(merchant_id VARCHAR(80) PRIMARY KEY) ON COMMIT DROP");
    const targets = await client.query(`
      INSERT INTO targets SELECT merchant_id FROM demo_sandboxes
      WHERE starts_with(merchant_id, $1) AND expires_at < NOW() - $2::integer * INTERVAL '1 day' AND created_at < NOW() - INTERVAL '1 day'
    `, [sandboxPrefix, retentionDays]);
    sandboxes = targets.rowCount ?? 0;
    if (confirm && sandboxes > 0) {
      // The exemption ends with this transaction, whether it commits, fails or loses its connection.
      // The lock that ALTER TABLE takes stops every other session from writing journals meanwhile.
      await client.query("ALTER TABLE journal_transactions DISABLE TRIGGER journal_no_mutations");
      await client.query("ALTER TABLE posting_lines DISABLE TRIGGER posting_no_mutations");
      for (const [table, where] of steps) removed[table] = (await client.query(`DELETE FROM ${table} x ${where}`)).rowCount ?? 0;
      await client.query("ALTER TABLE posting_lines ENABLE TRIGGER posting_no_mutations");
      await client.query("ALTER TABLE journal_transactions ENABLE TRIGGER journal_no_mutations");
      await client.query("COMMIT");
    } else {
      await client.query("ROLLBACK");
    }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  // FULL shrinks the files. DEMO_MAX_DATABASE_MB measures those, so a plain VACUUM would leave a full demo closed.
  // Each table is locked while its remaining rows are copied, which needs that much free disk space.
  if (confirm && sandboxes > 0) for (const [table] of steps) await pool.query(`VACUUM (FULL, ANALYZE) ${table}`);
  return { sandboxes, removed, applied: confirm };
}
