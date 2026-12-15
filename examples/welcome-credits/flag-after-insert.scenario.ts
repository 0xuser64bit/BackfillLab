import type { ScenarioDefinition } from "backfilllab";

export default {
  name: "welcome-credits (flag after insert)",
  description: "Inserts credits, then flags the users in a second transaction.",
  schema: "schema.sql",
  seed: "seed.sql",
  backfill: { command: ["node", "flag-after-insert.mjs"] },
  invariants: [
    {
      name: "every user has exactly one welcome credit",
      violations: `SELECT u.id, count(c.id) AS credits
                     FROM users u LEFT JOIN credits c
                       ON c.user_id = u.id AND c.reason = 'welcome'
                    GROUP BY u.id HAVING count(c.id) <> 1
                    ORDER BY u.id`,
    },
  ],
  compare: {
    // A batch that is retried draws new ids from the sequence, so credits
    // are compared by their contents, not by id.
    ignoreColumns: { credits: ["id"] },
  },
} satisfies ScenarioDefinition;
