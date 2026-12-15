import type { ScenarioDefinition } from "backfilllab";

export default {
  name: "welcome-credits (one transaction)",
  description: "Inserts credits and flags the users in one statement.",
  schema: [
    "schema.sql",
    // In production, build it with CREATE UNIQUE INDEX CONCURRENTLY, so
    // writes to credits are not blocked while it builds.
    {
      sql: "CREATE UNIQUE INDEX credits_one_welcome ON credits (user_id) WHERE reason = 'welcome';",
    },
  ],
  seed: "seed.sql",
  backfill: { command: ["node", "one-transaction.mjs"] },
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
