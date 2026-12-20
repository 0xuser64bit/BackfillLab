import type { ScenarioDefinition } from "backfilllab";

export default {
  name: "titles-to-slugs (batched updates)",
  description:
    "Writes slugs in keyset batches, each its own short transaction.",
  schema: "schema.sql",
  seed: "seed.sql",
  backfill: { command: ["node", "batched-updates.mjs"] },
  invariants: [
    {
      name: "every slug matches its title",
      violations: `SELECT id, title, slug FROM articles
                    WHERE slug IS DISTINCT FROM lower(replace(title, ' ', '-'))
                    ORDER BY id`,
    },
    {
      name: "no article is added or removed",
      preserved: "SELECT count(*) FROM articles",
    },
    {
      name: "titles themselves never change",
      preserved: "SELECT md5(string_agg(title, '|' ORDER BY id)) FROM articles",
    },
  ],
  limits: {
    maxRowsPerCommit: 1000,
    forbidBlockingLocks: true,
  },
} satisfies ScenarioDefinition;
