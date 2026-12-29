import { randomUUID } from "node:crypto";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupSandboxes } from "../src/demo/cleanup.js";
import { openSandbox } from "../src/demo/sandbox.js";
import { initDatabase } from "../src/infra/initDb.js";
import { prepareDatabase } from "../src/infra/prepareDatabase.js";
import { createWebhookService } from "../src/webhook/lifecycle.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const tables = ["payment_intents", "journal_transactions", "posting_lines", "payment_events", "payment_operations", "gateway_execution_logs",
  "webhook_endpoints", "webhook_deliveries", "webhook_delivery_attempts", "reconciliation_runs", "reconciliation_discrepancies",
  "merchant_api_keys", "dashboard_users", "dashboard_sessions", "demo_sandboxes"];

describe.skipIf(!databaseUrl)("demo storage on real PostgreSQL", () => {
  const schema = `test_storage_${randomUUID().replaceAll("-", "")}`;
  const options = `-c search_path=${schema}`;
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const connect = () => new pg.Pool({ connectionString: databaseUrl, options });
  const pools: pg.Pool[] = [];
  let pool: pg.Pool;

  /** Each call is a separate application instance with its own connections. */
  const instance = () => {
    const own = connect();
    pools.push(own);
    const webhooks = createWebhookService(own, { encryptionKey: "5a".repeat(32) });
    const db = new Kysely<never>({ dialect: new PostgresDialect({ pool: own }) });
    return { webhooks, open: (dailyLimit = 15, maxDatabaseMb = 0) => openSandbox(own, db as never, webhooks, { dailyLimit, maxDatabaseMb }) };
  };
  const count = async (table: string) => (await pool.query(`SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0].n as number;
  const age = (merchantId: string, days: number) => pool.query(
    "UPDATE demo_sandboxes SET created_at=created_at-$2::int*INTERVAL '1 day', expires_at=expires_at-$2::int*INTERVAL '1 day' WHERE merchant_id=$1", [merchantId, days]);

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = connect();
    pools.push(pool);
    await initDatabase(pool);
  }, 60_000);
  afterAll(async () => {
    await Promise.all(pools.map(item => item.end()));
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it("admits exactly 15 of 24 simultaneous visitors across two instances, and a restart changes nothing", async () => {
    const [first, second] = [instance(), instance()];
    const results = await Promise.allSettled(Array.from({ length: 24 }, (_, index) => (index % 2 ? first : second).open()));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(15);
    for (const result of results) if (result.status === "rejected") expect(result.reason).toMatchObject({ status: 429, code: "demo_capacity_reached" });
    expect(await count("demo_sandboxes")).toBe(15);
    await expect(instance().open()).rejects.toMatchObject({ code: "demo_capacity_reached" });
    // A refused visitor leaves nothing behind.
    expect(await count("dashboard_users")).toBe(15);
  }, 40_000);

  it("counts any rolling 24 hours, and closing a sandbox early does not free its place", async () => {
    const { rows } = await pool.query("SELECT merchant_id FROM demo_sandboxes ORDER BY merchant_id LIMIT 2");
    await pool.query("UPDATE demo_sandboxes SET closed_at=NOW(), expires_at=NOW() WHERE merchant_id=$1", [rows[0].merchant_id]);
    await expect(instance().open()).rejects.toMatchObject({ code: "demo_capacity_reached" });
    await pool.query("UPDATE demo_sandboxes SET created_at=NOW()-INTERVAL '23 hours 59 minutes' WHERE merchant_id=$1", [rows[1].merchant_id]);
    await expect(instance().open()).rejects.toMatchObject({ code: "demo_capacity_reached" });
    await pool.query("UPDATE demo_sandboxes SET created_at=NOW()-INTERVAL '24 hours 1 minute' WHERE merchant_id=$1", [rows[1].merchant_id]);
    await expect(instance().open()).resolves.toMatchObject({ role: "demo" });
  }, 20_000);

  it("stops opening sandboxes when the database is too large", async () => {
    await expect(instance().open(1000, 1)).rejects.toMatchObject({ status: 503, code: "demo_storage_full" });
    await expect(instance().open(1000, 1_000_000)).resolves.toBeDefined();
  }, 20_000);

  it("removes only expired sandboxes past the retention period, and keeps the ledger append-only", async () => {
    const { webhooks, open } = instance();
    const [old, recent] = [await open(1000), await open(1000)];
    // Real deliveries, so that every dependent table has rows to remove.
    while (await webhooks.publishBatch()) { /* drain the outbox */ }
    for (let index = 0; index < 5; index += 1) await webhooks.deliverNext();
    await age(old.merchantId, 9);
    await age(recent.merchantId, 5);
    // A real merchant with a similar name must never qualify, even with a sandbox record.
    await pool.query("INSERT INTO demo_sandboxes(merchant_id,created_at,expires_at) VALUES ('sandboxshop',NOW()-INTERVAL '90 days',NOW()-INTERVAL '90 days')");
    await pool.query("INSERT INTO payment_intents(id,amount,currency,status,state_json,created_at,updated_at,merchant_id) VALUES ('pi_shop',1,'USD','RequiresPaymentMethod','{}',NOW(),NOW(),'sandboxshop')");

    const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async table => [table, await count(table)] as const)));
    const before = await snapshot();
    expect(await cleanupSandboxes(pool, { retentionDays: 7, confirm: false })).toMatchObject({ sandboxes: 1, applied: false });
    expect(await snapshot()).toEqual(before);

    const result = await cleanupSandboxes(pool, { retentionDays: 7, confirm: true });
    expect(result).toMatchObject({ sandboxes: 1, applied: true, removed: { payment_intents: 25, demo_sandboxes: 1 } });
    const after = await snapshot();
    for (const [table, removed] of Object.entries(result.removed)) expect(before[table]! - after[table]!, table).toBe(removed);
    const owners = (await pool.query("SELECT DISTINCT merchant_id FROM payment_intents")).rows.map(row => row.merchant_id);
    expect(owners).not.toContain(old.merchantId);
    expect(owners).toEqual(expect.arrayContaining([recent.merchantId, "sandboxshop"]));
    expect(await cleanupSandboxes(pool, { retentionDays: 7, confirm: true })).toMatchObject({ sandboxes: 0 });

    for (const statement of ["DELETE FROM journal_transactions", "UPDATE posting_lines SET amount=1", "TRUNCATE posting_lines"]) {
      await expect(pool.query(statement), statement).rejects.toThrow("append-only");
    }
  }, 30_000);

  it("returns the space to the disk, so that a full demo opens again after cleanup", async () => {
    const { merchantId } = await instance().open(1000);
    await age(merchantId, 30);
    // One transaction, so PostgreSQL cannot reuse the space of earlier row versions.
    await pool.query(`DO $$ BEGIN FOR i IN 1..200 LOOP UPDATE payment_intents SET updated_at=NOW() WHERE merchant_id='${merchantId}'; END LOOP; END $$`);
    // A newer sandbox behind the old one, as on a live site. A plain VACUUM can only shorten a file with nothing at its end.
    await instance().open(1000);
    const size = async () => Number((await pool.query("SELECT pg_total_relation_size('payment_intents') AS bytes")).rows[0].bytes);
    const before = await size();
    expect(before).toBeGreaterThan(1_000_000);
    await cleanupSandboxes(pool, { retentionDays: 7, confirm: true });
    expect(await size()).toBeLessThan(before / 2);
  }, 30_000);

  it("cannot reduce the daily count, and a failed cleanup leaves protection and data in place", async () => {
    await expect(cleanupSandboxes(pool, { retentionDays: 0, confirm: true })).rejects.toThrow("at least 1");
    const { open } = instance();
    const { merchantId } = await open(1000);
    await age(merchantId, 30);
    const before = await count("posting_lines");
    await pool.query("CREATE FUNCTION fail_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'interrupted'; END $$");
    await pool.query("CREATE TRIGGER fail_cleanup BEFORE DELETE ON demo_sandboxes FOR EACH ROW EXECUTE FUNCTION fail_cleanup()");
    await expect(cleanupSandboxes(pool, { retentionDays: 7, confirm: true })).rejects.toThrow("interrupted");
    await pool.query("DROP TRIGGER fail_cleanup ON demo_sandboxes");
    expect(await count("posting_lines")).toBe(before);
    await expect(pool.query("DELETE FROM posting_lines")).rejects.toThrow("append-only");
  }, 20_000);

  it("prepares a managed database with a limited role that can run the app but not weaken it", async () => {
    const role = `test_role_${randomUUID().slice(0, 8)}`;
    const target = `test_prepare_${randomUUID().replaceAll("-", "")}`;
    const app = new URL(databaseUrl!);
    app.username = role;
    const env = (password: string) => { app.password = password; return { MIGRATION_DATABASE_URL: databaseUrl, DATABASE_URL: app.href }; };
    const search = `-c search_path=${target}`;
    await admin.query(`CREATE SCHEMA ${target}`);
    let limited: pg.Pool | undefined;
    try {
      await prepareDatabase(env("first-fixture-password-1"), search);
      // Running it again is safe, and changes the password.
      await prepareDatabase(env("second-fixture-password-2"), search);
      limited = new pg.Pool({ connectionString: app.href, options: search });
      await limited.query("INSERT INTO demo_sandboxes(merchant_id,created_at,expires_at) VALUES ('sandbox_x',NOW()-INTERVAL '30 days',NOW()-INTERVAL '30 days')");
      for (const statement of ["CREATE TABLE extra(id INT)", "ALTER TABLE posting_lines DISABLE TRIGGER posting_no_mutations", "UPDATE schema_migrations SET name='x'", "CREATE ROLE other"]) {
        await expect(limited.query(statement), statement).rejects.toThrow(/permission denied|must be owner/);
      }
      await expect(cleanupSandboxes(limited, { retentionDays: 7, confirm: true })).rejects.toThrow("must be owner");
      await expect(prepareDatabase({ MIGRATION_DATABASE_URL: databaseUrl, DATABASE_URL: databaseUrl }, search)).rejects.toThrow("not the database owner");
      await expect(prepareDatabase(env("short"), search)).rejects.toThrow("at least 20");
    } finally {
      await limited?.end();
      await admin.query(`DROP SCHEMA ${target} CASCADE`);
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
    }
  }, 30_000);
});
