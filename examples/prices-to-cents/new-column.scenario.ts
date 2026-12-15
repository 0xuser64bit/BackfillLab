import type { ScenarioDefinition } from "backfilllab";

export default {
  name: "prices-to-cents (new column, idempotent)",
  description:
    "Fills a new price_cents column only where it is NULL, one statement per batch.",
  schema: [
    "schema.sql",
    { sql: "ALTER TABLE products ADD COLUMN price_cents bigint;" },
  ],
  seed: "seed.sql",
  backfill: { command: ["node", "new-column.mjs"] },
  invariants: [
    {
      name: "every price has its value in cents",
      violations:
        "SELECT id, price, price_cents FROM products WHERE price_cents IS DISTINCT FROM (price * 100)::bigint ORDER BY id",
    },
    {
      name: "prices themselves never change",
      preserved: "SELECT sum(price), count(*) FROM products",
    },
  ],
  limits: { maxRowsPerCommit: 500, forbidBlockingLocks: true },
} satisfies ScenarioDefinition;
