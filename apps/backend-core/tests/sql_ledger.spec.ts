import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import { LedgerRepository, makeSqlLedgerLayer } from "../src/ledger/repository.js";
import { JournalTransaction, AccountId } from "../src/ledger/types.js";
import { PaymentIntentId, MinorUnits } from "../src/domain/paymentIntent.js";

// Mock DB for fast unit tests without needing Docker running
const createMockKysely = () => {
  const postings: any[] = [];
  return {
    transaction: () => ({
      execute: async (callback: any) => {
        const trx = {
          insertInto: (table: string) => ({
            values: (data: any) => ({
              execute: async () => { if (table === "posting_lines") postings.push(...data); },
            }),
          }),
        };
        await callback(trx);
      },
    }),
    selectFrom: () => ({
      select: () => ({
        where: (_col: string, _op: string, val: string) => ({
          execute: async () => postings.filter((p) => p.account_id === val),
        }),
      }),
    }),
  } as any;
};

describe("Day 5: Persistent SQL Ledger", () => {
  const repoLayer = makeSqlLedgerLayer(createMockKysely());
  const escrowAcct = AccountId("Assets:GatewayEscrow");
  const merchantAcct = AccountId("Liabilities:MerchantPayable");

  it("persists balanced journal transactions into relational tables", async () => {
    const tx = new JournalTransaction({
      id: "tx_sql_001",
      intentId: PaymentIntentId("pi_123"),
      description: "Postgres persistent settlement",
      postings: [
        { accountId: escrowAcct, direction: "DEBIT", amount: MinorUnits(25000n) },
        { accountId: merchantAcct, direction: "CREDIT", amount: MinorUnits(25000n) },
      ],
      timestamp: new Date(),
    });

    const program = Effect.gen(function* () {
      const repo = yield* LedgerRepository;
      yield* repo.persistTransaction(tx);
      return yield* repo.getAccountBalance(escrowAcct);
    }).pipe(Effect.provide(repoLayer));

    const balance = await Effect.runPromise(program);
    expect(balance.debits).toBe(25000n);
    expect(balance.netBalance).toBe(25000n);
  });
});