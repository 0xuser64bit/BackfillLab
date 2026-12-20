/**
 * Files `backfilllab init` writes: a small, complete scenario that passes,
 * to copy and adapt. Paths are relative to the target directory.
 */
export const EXAMPLE_FILES: readonly {
  readonly path: string;
  readonly content: string;
}[] = [
  {
    path: "example.scenario.mts",
    content: `// A BackfillLab scenario: how to build the database, which command to run,
// and what must be true afterwards. Run it with: npx backfilllab run
//
// The type import is erased when Node.js runs this file, so the scenario
// works without installing backfilllab locally; install it as a dev
// dependency to get editor completion.
import type { ScenarioDefinition } from "backfilllab";

export default {
  description: "Fill users.email_lower in batches, safely resumable.",

  // Run in order, as the unprivileged role that owns the disposable database.
  schema: "example/schema.sql",
  // SQL seed steps run after setseed(), so random() gives the same data for
  // the same --seed.
  seed: "example/seed.sql",

  // Your backfill, unmodified. It receives DATABASE_URL and PGHOST, PGPORT,
  // PGUSER, PGPASSWORD and PGDATABASE pointing at a disposable database.
  backfill: {
    command: ["node", "example/backfill.mjs"],
    env: { BATCH_SIZE: "500" },
  },

  // Checked after every trial, in a read-only transaction.
  invariants: [
    {
      name: "every email has its lowercase form",
      violations:
        "SELECT id, email, email_lower FROM users WHERE email_lower IS DISTINCT FROM lower(email) ORDER BY id",
    },
    {
      name: "no user is added or removed",
      preserved: "SELECT count(*), sum(id) FROM users",
    },
  ],

  // Interrupt the backfill at 8 commit boundaries, chosen from the seed:
  // crash, ambiguous commit, connection loss, statement and lock timeout.
  faults: { trials: 8 },

  // Fail a trial if one transaction writes more than 500 rows or takes a
  // lock that blocks application reads or writes.
  limits: { maxRowsPerCommit: 500, forbidBlockingLocks: true },

  // One more trial with application traffic running at the same time. The
  // application writes both columns, as it would during the migration.
  concurrentWrites: {
    statements: [
      "UPDATE users SET email = 'Renamed' || id || '@Example.TEST', email_lower = 'renamed' || id || '@example.test' WHERE id = 1 + floor(random() * 5000)::int",
    ],
  },
} satisfies ScenarioDefinition;
`,
  },
  {
    path: "example/schema.sql",
    content: `-- The schema before the backfill, including the new, still empty column.
CREATE TABLE users (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email       text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  email_lower text
);
`,
  },
  {
    path: "example/seed.sql",
    content: `-- Synthetic data only: never copy production data into a scenario.
INSERT INTO users (email)
SELECT format('User%s.%s@Example.TEST', n, substr(md5(random()::text), 1, 6))
  FROM generate_series(1, 5000) AS n;
`,
  },
  {
    path: "example/backfill.mjs",
    content: `// Fills users.email_lower in key-ordered batches. Safe to interrupt and
// restart at any point: each batch is one statement that only touches rows
// that still need it, so redoing work changes nothing.
//
// Needs the pg driver: npm install --save-dev pg
import pg from "pg";

const batchSize = Number(process.env.BATCH_SIZE ?? "500");
const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  application_name: "backfill-email-lower",
});
await client.connect();
// Fail fast instead of queueing behind application transactions: the
// backfill is safe to restart, a blocked production table is not.
await client.query("SET lock_timeout = '5s'; SET statement_timeout = '60s'");

// The cursor (last id seen) moves forward by key, so no batch rescans rows
// that are already done. It advances by the rows each batch selected, not
// the rows it updated: a row deleted meanwhile must not end the loop.
let lastId = "0";
for (;;) {
  const { rows } = await client.query(
    \`WITH batch AS (
       SELECT id FROM users
        WHERE id > $1 AND email_lower IS NULL
        ORDER BY id LIMIT $2
     ), updated AS (
       UPDATE users SET email_lower = lower(users.email)
         FROM batch WHERE users.id = batch.id
     )
     SELECT max(id)::text AS last_id FROM batch\`,
    [lastId, batchSize],
  );
  if (rows[0].last_id === null) {
    break;
  }
  lastId = rows[0].last_id;
}

await client.end();
`,
  },
];
