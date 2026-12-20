import type { ScenarioDefinition } from "backfilllab";

export default {
  name: "archive-orders (move in one statement)",
  description:
    "Deletes old orders and archives exactly the deleted rows in one statement.",
  schema: "schema.sql",
  seed: "seed.sql",
  backfill: { command: ["node", "move-in-one-statement.mjs"] },
  invariants: [
    {
      name: "no order is both live and archived",
      violations: `SELECT o.id FROM orders o
                     JOIN orders_archive a ON a.id = o.id
                    ORDER BY o.id`,
    },
    {
      name: "only orders from before 2024 are archived",
      violations: `SELECT id, placed_at FROM orders_archive
                    WHERE placed_at >= timestamptz '2024-01-01 00:00:00+00'
                    ORDER BY id`,
    },
    {
      name: "no order from before 2024 is still live",
      violations: `SELECT id, placed_at FROM orders
                    WHERE placed_at < timestamptz '2024-01-01 00:00:00+00'
                    ORDER BY id`,
    },
    {
      name: "every order is kept exactly once",
      preserved: `SELECT count(*), sum(total_cents)
                    FROM (SELECT total_cents FROM orders
                          UNION ALL
                          SELECT total_cents FROM orders_archive) AS every_order`,
    },
  ],
} satisfies ScenarioDefinition;
