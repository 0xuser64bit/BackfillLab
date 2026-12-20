import type { ScenarioDefinition } from "backfilllab";

export default {
  name: "titles-to-slugs (lock, then one UPDATE)",
  description:
    "Locks the table, then writes every article's slug in one transaction.",
  schema: "schema.sql",
  seed: "seed.sql",
  backfill: { command: ["node", "lock-then-update.mjs"] },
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
  // The result is correct; only how it was produced is not. The limits are
  // this scenario's rules, so the fixed version runs under them too.
  limits: {
    maxRowsPerCommit: 1000,
    forbidBlockingLocks: true,
  },
} satisfies ScenarioDefinition;
