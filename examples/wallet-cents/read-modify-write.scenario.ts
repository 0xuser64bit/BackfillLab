import type { ScenarioDefinition } from "backfilllab";

export default {
  name: "wallet-cents (read, convert, write back)",
  description:
    "Reads balances, converts them in the application and writes the results back.",
  schema: "schema.sql",
  seed: "seed.sql",
  backfill: { command: ["node", "read-modify-write.mjs"] },
  invariants: [
    {
      name: "cents always match the balance",
      violations:
        "SELECT id, balance, balance_cents FROM accounts WHERE balance_cents IS DISTINCT FROM (balance * 100)::bigint ORDER BY id",
    },
    {
      name: "money is neither created nor destroyed",
      preserved: "SELECT count(*), sum(balance) FROM accounts",
    },
  ],
  // Payments keep arriving while the backfill runs. The application writes
  // the new column too once it is set, as a dual-writing deploy would.
  concurrentWrites: {
    statements: [
      `UPDATE accounts
          SET balance = balance + 1.50,
              balance_cents = balance_cents + 150
        WHERE id = 1 + floor(random() * 200)::int`,
    ],
    workers: 2,
    pauseMs: 1,
  },
} satisfies ScenarioDefinition;
