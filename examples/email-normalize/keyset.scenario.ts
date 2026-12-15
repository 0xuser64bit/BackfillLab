import type { ScenarioDefinition } from "backfilllab";

export default {
  name: "email-normalize (keyset pagination)",
  description:
    "Normalizes emails in key-ordered batches of one statement each.",
  schema: "schema.sql",
  seed: "seed.sql",
  backfill: { command: ["node", "keyset.mjs"] },
  invariants: [
    {
      name: "every email is normalized",
      violations:
        "SELECT id, email, email_normalized FROM users WHERE email_normalized IS DISTINCT FROM lower(trim(email)) ORDER BY id",
    },
    {
      name: "emails themselves never change",
      preserved:
        "SELECT count(*), md5(string_agg(email, ',' ORDER BY id)) FROM users",
    },
  ],
} satisfies ScenarioDefinition;
