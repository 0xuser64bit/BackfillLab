import type { ScenarioDefinition } from "backfilllab";

export default {
  name: "invoice-cents (propagated errors)",
  description:
    "Converts invoice amounts to cents and lets a failed batch stop the run so it restarts.",
  schema: "schema.sql",
  seed: "seed.sql",
  backfill: { command: ["node", "propagate-errors.mjs"] },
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
  faults: { kinds: ["statement-timeout", "lock-timeout"] },
  limits: { maxRowsPerCommit: 200, forbidBlockingLocks: true },
} satisfies ScenarioDefinition;
