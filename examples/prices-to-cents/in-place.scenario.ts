import type { ScenarioDefinition } from "backfilllab";

export default {
  name: "prices-to-cents (in place, separate checkpoint)",
  description:
    "Multiplies prices by 100 in batches and saves a checkpoint after each batch, in its own transaction.",
  schema: "schema.sql",
  seed: "seed.sql",
  backfill: { command: ["node", "in-place.mjs"] },
  invariants: [
    {
      name: "prices are plausible (at most $1,000.00 in cents)",
      violations:
        "SELECT id, sku, price FROM products WHERE price > 100000 ORDER BY id",
    },
    { name: "no product is lost", preserved: "SELECT count(*) FROM products" },
  ],
  compare: { ignoreTables: ["backfill_progress"] },
} satisfies ScenarioDefinition;
