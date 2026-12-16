import type { ScenarioDefinition } from "backfilllab";

export default {
  name: "invoice-cents (swallowed batch errors)",
  description:
    "Converts invoice amounts to cents and keeps going when a batch statement fails.",
  schema: "schema.sql",
  seed: "seed.sql",
  backfill: { command: ["node", "swallow-errors.mjs"] },
  invariants: [
    {
      name: "every invoice has its cents",
      violations:
        "SELECT id, amount, amount_cents FROM invoices WHERE amount_cents IS DISTINCT FROM round(amount * 100)::bigint ORDER BY id",
    },
    {
      name: "no invoice is lost",
      preserved: "SELECT count(*), sum(amount) FROM invoices",
    },
  ],
  // A dropped connection kills the next query, so only server-side statement
  // errors expose a script that swallows failures and moves on.
  faults: { kinds: ["statement-timeout", "lock-timeout"] },
  limits: { maxRowsPerCommit: 200, forbidBlockingLocks: true },
} satisfies ScenarioDefinition;
