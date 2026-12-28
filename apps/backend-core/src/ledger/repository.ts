import { Effect, Context, Layer, Data } from "effect";
import { Kysely } from "kysely";
import { DatabaseSchema } from "./schema.js";
import { JournalTransaction } from "./types.js";
import { validateJournalTransaction } from "./engine.js";

export class SqlLedgerError extends Data.TaggedError("SqlLedgerError")<{
  readonly operation: string;
  readonly message: string;
}> {}

export interface LedgerRepositoryApi {
  readonly persistTransaction: (tx: JournalTransaction) => Effect.Effect<void, SqlLedgerError>;
  readonly getAccountBalance: (accountId: string) => Effect.Effect<{
    debits: bigint;
    credits: bigint;
    netBalance: bigint;
  }, SqlLedgerError>;
}

export class LedgerRepository extends Context.Tag("LedgerRepository")<
  LedgerRepository,
  LedgerRepositoryApi
>() {}

export const makeSqlLedgerRepository = (db: Kysely<DatabaseSchema>): LedgerRepositoryApi => ({
  persistTransaction: (tx) =>
    Effect.gen(function* () {
      const validation = validateJournalTransaction(tx);
      if (validation._tag === "Left") {
        return yield* Effect.fail(
          new SqlLedgerError({ operation: "VALIDATION", message: "Ledger math is unbalanced!" })
        );
      }

      yield* Effect.tryPromise({
        try: async () => {
          await db.transaction().execute(async (trx) => {
            await trx.insertInto("journal_transactions").values({
              id: tx.id,
              intent_id: tx.intentId,
              description: tx.description,
              posted_at: tx.timestamp,
            }).execute();

            await trx.insertInto("posting_lines").values(
              tx.postings.map((p) => ({
                transaction_id: tx.id,
                account_id: p.accountId,
                direction: p.direction,
                amount: p.amount.toString(),
              }))
            ).execute();
          });
        },
        catch: (err) => new SqlLedgerError({ operation: "SQL_INSERT", message: String(err) }),
      });
    }),

  getAccountBalance: (accountId) =>
    Effect.tryPromise({
      try: async () => {
        const rows = await db
          .selectFrom("posting_lines")
          .select(["direction", "amount"])
          .where("account_id", "=", accountId)
          .execute();

        let debits = 0n;
        let credits = 0n;
        for (const row of rows) {
          const amount = BigInt(row.amount);
          if (row.direction === "DEBIT") debits += amount;
          else credits += amount;
        }
        return { debits, credits, netBalance: debits - credits };
      },
      catch: (err) => new SqlLedgerError({ operation: "GET_BALANCE", message: String(err) }),
    }),
});

export const makeSqlLedgerLayer = (db: Kysely<DatabaseSchema>) =>
  Layer.succeed(LedgerRepository, makeSqlLedgerRepository(db));
