import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Effect } from "effect";
import { Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordReconciliation } from "../src/api/reconciliation.js";
import { PaymentIntentId } from "../src/domain/paymentIntent.js";
import { GatewayError } from "../src/engine/algebra.js";
import { capturePayment, executePaymentAttempt, refundPayment } from "../src/engine/orchestrator.js";
import { createPaymentIntent, makeSqlPaymentIntentRepository, serializePaymentIntent } from "../src/engine/paymentIntentRepository.js";
import { makeRedisEngineLayer } from "../src/engine/redisLayer.js";
import { runSqlPaymentOperation, type SqlPaymentOperationContext } from "../src/engine/sqlPaymentOperation.js";
import { executeChaosAwareCapture, executeChaosAwareCharge, executeChaosAwareRefund } from "../src/gateway/connector.js";
import { initDatabase } from "../src/infra/initDb.js";
import { makeSqlLedgerRepository } from "../src/ledger/repository.js";
import type { DatabaseSchema } from "../src/ledger/schema.js";
import type { RedisClient } from "../src/redisClient.js";

const unwrap = async <T, E>(program: Effect.Effect<T, E>): Promise<T> => {
  const result = await Effect.runPromise(Effect.either(program));
  if (result._tag === "Left") throw result.left;
  return result.right;
};

describe.skipIf(!process.env.TEST_DATABASE_URL)("Real PostgreSQL payment recovery and invariants", () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const db = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool }) });
  const payments = makeSqlPaymentIntentRepository(db);
  beforeAll(async () => initDatabase(pool));
  afterAll(async () => db.destroy());

  const merchantId = `financial-${randomUUID()}`;
  const create = async (currency: "USD" | "EUR" = "USD") => {
    const id = PaymentIntentId(`pi_${randomUUID()}`);
    await unwrap(payments.create(createPaymentIntent({ id, amount: 101n, currency }), merchantId));
    return id;
  };

  const engine = (ctx: SqlPaymentOperationContext, beforeAuth = () => {}, loseReply = false) =>
    makeRedisEngineLayer(
      {} as RedisClient,
      request => ctx.gatewayEffect(() => {
        beforeAuth();
        return executeChaosAwareCharge("STRIPE", { ...request, operationKey: ctx.operationId }, []);
      }, loseReply),
      request => ctx.gatewayEffect(() => executeChaosAwareCapture("STRIPE", { ...request, operationKey: ctx.operationId }, [])),
      () => Effect.die("No cancellation expected"),
      makeSqlPaymentIntentRepository(ctx.db, ctx.operationId),
      makeSqlLedgerRepository(ctx.db),
      request => ctx.gatewayEffect(() => executeChaosAwareRefund("STRIPE", { ...request, operationKey: ctx.operationId }, [])),
      true,
    );

  it("recovers an interrupted authorization using the durable gateway reply and matching key", async () => {
    const intentId = await create();
    const request = { merchantId, intentId, key: randomUUID(), kind: "confirm", fingerprint: "tok_unknown" } as const;
    let dispatched = 0;
    const attempt = (client: Kysely<DatabaseSchema>) => runSqlPaymentOperation(client, request, async ctx =>
      ctx.committedState ?? serializePaymentIntent(await unwrap(executePaymentAttempt(intentId, "tok_unknown", true)
        .pipe(Effect.provide(engine(ctx, () => { dispatched += 1; }, true))))));

    await expect(attempt(db)).rejects.toMatchObject({ _tag: "GatewayError", code: "OUTCOME_UNKNOWN" });
    expect((await unwrap(payments.get(intentId)))?._tag).toBe("Processing");
    await expect(runSqlPaymentOperation(db, { ...request, key: randomUUID() }, async () => null))
      .rejects.toMatchObject({ _tag: "IdempotencyConflictError" });

    const reopened = new Kysely<DatabaseSchema>({
      dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL }) }),
    });
    try {
      const approved = await attempt(reopened);
      expect(approved.status).toBe("Authorized");
      expect(await attempt(reopened)).toEqual(approved);
    } finally {
      await reopened.destroy();
    }
    expect(dispatched).toBe(1);
    await expect(runSqlPaymentOperation(db, { ...request, fingerprint: "tok_declined" }, async () => null))
      .rejects.toMatchObject({ _tag: "IdempotencyConflictError" });
    expect(await db.selectFrom("payment_events").select("id").where("intent_id", "=", intentId)
      .where("event_type", "=", "payment.authorized").execute()).toHaveLength(1);
  });

  it("serializes competing payment mutations and denies the same intent across merchants", async () => {
    const intentId = await create();
    const request = { merchantId, intentId, key: randomUUID(), kind: "capture", fingerprint: "" } as const;
    let unblock!: () => void;
    const active = new Promise<void>(resolve => { unblock = resolve; });
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const first = runSqlPaymentOperation(db, request, async () => {
      entered();
      await active;
      return { settled: true };
    });
    await ready;
    try {
      await expect(runSqlPaymentOperation(db, { ...request, kind: "cancel", key: randomUUID() }, async () => {
        throw new Error("Concurrent action ran");
      })).rejects.toMatchObject({ _tag: "IdempotencyConflictError" });
      await expect(runSqlPaymentOperation(db, { ...request, merchantId: randomUUID() }, async () => {
        throw new Error("Other tenant action ran");
      })).rejects.toMatchObject({ _tag: "IntentNotFoundError" });
    } finally {
      unblock();
      await first;
    }
  });

  it("releases the intent after a definitive simulator rejection", async () => {
    const intentId = await create();
    const request = { merchantId, intentId, key: randomUUID(), kind: "capture", fingerprint: "" } as const;
    await expect(runSqlPaymentOperation(db, request, ctx => unwrap(ctx.gatewayEffect(() =>
      Effect.fail(new GatewayError({ code: "CAPTURE_FAILED", message: "Simulated rejection" })),
    )))).rejects.toMatchObject({ _tag: "GatewayError", code: "CAPTURE_FAILED" });
    expect(await db.selectFrom("payment_operations").select(["status", "gateway_result"])
      .where("merchant_id", "=", merchantId).where("idempotency_key", "=", request.key).executeTakeFirst())
      .toEqual({ status: "FAILED", gateway_result: null });
    await expect(runSqlPaymentOperation(db, { ...request, kind: "cancel", key: randomUUID() }, async () => true))
      .resolves.toBe(true);
  });

  it("recovers a capture committed before the HTTP response and balances split refunds by currency", async () => {
    const intentId = await create("EUR");
    const authorize = { merchantId, intentId, key: randomUUID(), kind: "confirm", fingerprint: "tok_approved" } as const;
    await runSqlPaymentOperation(db, authorize, async ctx =>
      serializePaymentIntent(await unwrap(executePaymentAttempt(intentId, "tok_approved", true).pipe(Effect.provide(engine(ctx))))));
    const capture = { merchantId, intentId, key: randomUUID(), kind: "capture", fingerprint: "" } as const;
    await expect(runSqlPaymentOperation(db, capture, async ctx => {
      await unwrap(capturePayment(intentId).pipe(Effect.provide(engine(ctx))));
      throw new Error("Response interrupted after commit");
    })).rejects.toThrow("Response interrupted after commit");
    const recovered = await runSqlPaymentOperation(db, capture, async ctx => ctx.committedState);
    expect(recovered?.status).toBe("Captured");

    for (const amount of [33n, 68n]) {
      const request = { merchantId, intentId, key: randomUUID(), kind: "refund", fingerprint: amount.toString() } as const;
      await runSqlPaymentOperation(db, request, async ctx => serializePaymentIntent(await unwrap(
        refundPayment(intentId, `ref_${ctx.operationId}`, amount).pipe(Effect.provide(engine(ctx))),
      )));
    }
    expect((await unwrap(payments.get(intentId)))?._tag).toBe("Refunded");
    const balances = await sql<{ currency: string; amount: string }>`
      SELECT a.currency, SUM(CASE WHEN p.direction = 'DEBIT' THEN p.amount ELSE -p.amount END)::text AS amount
      FROM posting_lines p JOIN accounts a ON a.id = p.account_id
      JOIN journal_transactions j ON j.id = p.transaction_id WHERE j.intent_id = ${intentId}
      GROUP BY a.id, a.currency
    `.execute(db);
    expect(balances.rows).toEqual(Array.from({ length: 3 }, () => ({ currency: "EUR", amount: "0" })));
    expect(await db.selectFrom("journal_transactions").select("id").where("intent_id", "=", intentId).execute()).toHaveLength(3);
  });

  it("rejects incomplete, mixed-currency and changed journals in PostgreSQL", async () => {
    const intentId = await create("EUR");
    const id = `invalid_${randomUUID()}`;
    const createJournal = (connection: Kysely<DatabaseSchema>) => connection.insertInto("journal_transactions").values({
      id, intent_id: intentId, description: "Constraint check", posted_at: new Date(),
    }).execute();
    await expect(createJournal(db)).rejects.toMatchObject({ code: "23514" });
    await expect(db.transaction().execute(async trx => {
      await createJournal(trx);
      await trx.insertInto("posting_lines").values({
        transaction_id: id, account_id: "Assets:GatewayEscrow", direction: "DEBIT", amount: "10",
      }).execute();
    })).rejects.toMatchObject({ code: "23514" });
    await db.transaction().execute(async trx => {
      await createJournal(trx);
      await trx.insertInto("posting_lines").values([
        { transaction_id: id, account_id: "Assets:GatewayEscrow:EUR", direction: "DEBIT", amount: "10" },
        { transaction_id: id, account_id: "Liabilities:MerchantPayable:EUR", direction: "CREDIT", amount: "10" },
      ]).execute();
    });
    await expect(db.insertInto("posting_lines").values({
      transaction_id: id, account_id: "Revenue:PlatformFees:EUR", direction: "CREDIT", amount: "10",
    }).execute()).rejects.toMatchObject({ code: "23514" });
    await expect(db.updateTable("journal_transactions").set({ description: "Mutation" }).where("id", "=", id).execute())
      .rejects.toMatchObject({ code: "23000" });
    await expect(db.deleteFrom("posting_lines").where("transaction_id", "=", id).execute())
      .rejects.toMatchObject({ code: "23000" });
  });

  it("preserves discrepancy currencies and large settlement totals", async () => {
    const intentId = await create();
    const authorize = { merchantId, intentId, key: randomUUID(), kind: "confirm", fingerprint: "tok_approved" } as const;
    const authorization = await runSqlPaymentOperation(db, authorize, async ctx =>
      serializePaymentIntent(await unwrap(executePaymentAttempt(intentId, "tok_approved", true).pipe(Effect.provide(engine(ctx))))));
    const capture = { merchantId, intentId, key: randomUUID(), kind: "capture", fingerprint: "" } as const;
    await runSqlPaymentOperation(db, capture, async ctx =>
      serializePaymentIntent(await unwrap(capturePayment(intentId).pipe(Effect.provide(engine(ctx))))));

    const grossAmount = "99999999999999999999";
    const feed = { currency: "EUR", grossAmount, feeAmount: "0" };
    const report = await recordReconciliation(pool, db, merchantId, {
      settlementRecords: [
        { ...feed, intentId, acquirerTxId: authorization.gatewayTransactionId },
        { ...feed, intentId: "pi_unmatched_fixture", acquirerTxId: "acquirer_first" },
        { ...feed, intentId: "pi_unmatched_fixture", acquirerTxId: "acquirer_second" },
      ],
    });
    expect(report).toMatchObject({ totalSettledVolume: "299999999999999999997", netVariance: "199999999999999999998" });
    expect(report.discrepancies).toEqual(expect.arrayContaining([
      expect.objectContaining({ intentId, reason: "CURRENCY_MISMATCH", expectedGross: "101",
        expectedCurrency: "USD", actualGross: grossAmount, actualCurrency: "EUR" }),
      expect.objectContaining({ reason: "DUPLICATE_GATEWAY", actualGross: "199999999999999999998", actualCurrency: "EUR" }),
    ]));

    const settledAt = new Date();
    const windowed = await recordReconciliation(pool, db, merchantId, {
      window: {
        start: new Date(settledAt.getTime() - 60_000).toISOString(),
        end: new Date(settledAt.getTime() + 60_000).toISOString(),
      },
      settlementRecords: [{ ...feed, intentId, acquirerTxId: authorization.gatewayTransactionId, settledAt: settledAt.toISOString() }],
    });
    expect(windowed.discrepancies).toEqual(expect.arrayContaining([
      expect.objectContaining({ intentId, reason: "CURRENCY_MISMATCH", expectedCurrency: "USD", actualCurrency: "EUR" }),
    ]));
  });

  it("rejects invalid UTC calendar dates before saving a reconciliation run", async () => {
    const settlement = { intentId: "pi_fixture", acquirerTxId: "acquirer_fixture", currency: "USD", grossAmount: "100", feeAmount: "0" };
    await expect(recordReconciliation(pool, db, merchantId, {
      settlementRecords: [{ ...settlement, settledAt: "2026-02-31T12:00:00Z" }],
    })).rejects.toMatchObject({ status: 400, code: "invalid_request_error" });
    await expect(recordReconciliation(pool, db, merchantId, {
      window: { start: "2026-02-31T12:00:00Z", end: "2026-03-04T12:00:00Z" },
      settlementRecords: [{ ...settlement, settledAt: "2026-03-04T11:00:00Z" }],
    })).rejects.toMatchObject({ status: 400, code: "invalid_request_error" });
  });

  it("upgrades a legacy database and relinks historical foreign-currency postings", async () => {
    const schema = `financial_upgrade_${randomUUID().replaceAll("-", "")}`;
    await pool.query(`CREATE SCHEMA "${schema}"`);
    const legacy = new pg.Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path=${schema}`,
    });
    try {
      await legacy.query(await readFile(new URL("../src/persistence/migrations/001_initial_schema.sql", import.meta.url), "utf8"));
      await legacy.query(`
        ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_intent_id_fkey;
        ALTER TABLE journal_transactions ALTER COLUMN posted_at TYPE TIMESTAMP USING posted_at AT TIME ZONE 'UTC';
        INSERT INTO accounts (id, account_type, currency) VALUES
          ('Assets:GatewayEscrow', 'ASSET', 'USD'), ('Liabilities:MerchantPayable', 'LIABILITY', 'USD');
        INSERT INTO payment_intents (id, amount, currency, status, state_json, created_at, updated_at)
          VALUES ('legacy_intent', 123, 'GBP', 'Captured', '{}', NOW(), NOW());
        INSERT INTO journal_transactions (id, intent_id, posted_at)
          VALUES ('capture_legacy_intent', 'legacy_intent', '2026-01-02 03:04:05');
        INSERT INTO posting_lines (transaction_id, account_id, direction, amount) VALUES
          ('capture_legacy_intent', 'Assets:GatewayEscrow', 'DEBIT', 123),
          ('capture_legacy_intent', 'Liabilities:MerchantPayable', 'CREDIT', 123);
      `);
      await initDatabase(legacy);
      await initDatabase(legacy);
      const { rows } = await legacy.query(`
        SELECT p.account_id, p.amount::text, i.merchant_id, j.posted_at
        FROM posting_lines p JOIN journal_transactions j ON j.id = p.transaction_id
        JOIN payment_intents i ON i.id = j.intent_id ORDER BY p.id
      `);
      expect(rows).toEqual([
        { account_id: "Assets:GatewayEscrow:GBP", amount: "123", merchant_id: "demo", posted_at: new Date("2026-01-02T03:04:05Z") },
        { account_id: "Liabilities:MerchantPayable:GBP", amount: "123", merchant_id: "demo", posted_at: new Date("2026-01-02T03:04:05Z") },
      ]);
    } finally {
      await legacy.end();
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    }
  });
});
