import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { Effect } from "effect";
import pg from "pg";
import { Kysely, PostgresDialect, sql } from "kysely";
import { makeSqlPaymentIntentRepository, createPaymentIntent } from "../src/engine/paymentIntentRepository.js";
import { DatabaseSchema } from "../src/ledger/schema.js";
import { initDatabase } from "../src/infra/initDb.js";
import { Authorized, Captured, PaymentIntentId, MinorUnits } from "../src/domain/paymentIntent.js";
import { JournalTransaction, AccountId } from "../src/ledger/types.js";
import { buildLifecycleEvent } from "../src/events.js";
import { fetchLedgerReconciliationData } from "../src/reconciliation/fetcher.js";

// Explicit opt-in: use a disposable database, never an operator's production database.
const enabled = Boolean(process.env.TEST_DATABASE_URL);
describe.skipIf(!enabled)("Real PostgreSQL atomic payment commits", () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const db = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool }) });
  const repository = makeSqlPaymentIntentRepository(db);
  beforeAll(async () => { await initDatabase(pool); });
  afterAll(async () => { await db.destroy(); });
  async function setup() {
    const id = PaymentIntentId(`pi_${crypto.randomUUID().replaceAll("-", "")}`);
    await Effect.runPromise(repository.create(createPaymentIntent({ id, amount: 100n, currency: "USD" })));
    const authorized = new Authorized({ intentId: id, amount: MinorUnits(100n), currency: "USD", gatewayTransactionId: "stripe_test", acquirerId: "STRIPE", authorizedAt: new Date() });
    await Effect.runPromise(repository.set(id, authorized));
    const captured = new Captured({ intentId: id, amount: MinorUnits(100n), currency: "USD", gatewayTransactionId: "stripe_test", gatewayCaptureId: "cap_test", acquirerId: "STRIPE", capturedAt: new Date() });
    const journal = new JournalTransaction({ id: `capture_${id}`, intentId: id, description: "Customer payment settlement", timestamp: new Date(), postings: [
      { accountId: AccountId("Assets:GatewayEscrow"), direction: "DEBIT", amount: MinorUnits(100n) },
      { accountId: AccountId("Liabilities:MerchantPayable"), direction: "CREDIT", amount: MinorUnits(97n) },
      { accountId: AccountId("Revenue:PlatformFees"), direction: "CREDIT", amount: MinorUnits(3n) },
    ] });
    return { id, authorized, captured, journal };
  }
  it("rolls back journal and state if event insertion fails", async () => {
    const { id, authorized, captured, journal } = await setup();
    const event = { ...buildLifecycleEvent(captured)!, id: "x".repeat(81) };
    const outcome = await Effect.runPromiseExit(repository.set(id, captured, event, [journal], authorized));
    expect(outcome._tag).toBe("Failure");
    expect((await Effect.runPromise(repository.get(id)))?._tag).toBe("Authorized");
    expect(await db.selectFrom("journal_transactions").selectAll().where("intent_id", "=", id).execute()).toEqual([]);
  });
  it("commits journal, state and event together and makes the capture reconcilable", async () => {
    const { id, authorized, captured, journal } = await setup();
    await Effect.runPromise(repository.set(id, captured, buildLifecycleEvent(captured)!, [journal], authorized));
    expect((await Effect.runPromise(repository.get(id)))?._tag).toBe("Captured");
    const results = await Effect.runPromise(fetchLedgerReconciliationData(db, [id]));
    expect(results).toEqual([{ intentId: id, transactionId: journal.id, grossSettled: 100n, feeRetained: 3n, currency: "USD" }]);
    expect(await db.selectFrom("payment_events").select("id").where("intent_id", "=", id).where("event_type", "=", "payment.captured").execute()).toHaveLength(1);
  });
  it("allows only one writer from the same observed state", async () => {
    const { id, authorized, captured, journal } = await setup();
    const outcomes = await Promise.all([1, 2].map(() => Effect.runPromiseExit(repository.set(id, captured, buildLifecycleEvent(captured)!, [journal], authorized))));
    expect(outcomes.filter(o => o._tag === "Success")).toHaveLength(1);
    expect(outcomes.filter(o => o._tag === "Failure")).toHaveLength(1);
    const count = await sql<{ count: string }>`select count(*)::text as count from posting_lines where transaction_id = ${journal.id}`.execute(db);
    expect(count.rows[0]?.count).toBe("3");
  });
});
