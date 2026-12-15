// FIXED: computes cents inside the UPDATE. Under PostgreSQL's default READ
// COMMITTED isolation, an UPDATE that finds a row changed by a concurrent
// payment waits for it, then re-reads the row before writing, so the
// conversion always uses the latest balance.
import pg from "pg";

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  application_name: "backfill-balance-cents",
});
await client.connect();
// Fail fast rather than queue behind payments: this backfill is safe to
// restart, blocked payments are not.
await client.query("SET lock_timeout = '5s'; SET statement_timeout = '60s'");

let lastId = "0";
for (;;) {
  const { rows } = await client.query(
    `WITH batch AS (
       SELECT id FROM accounts
        WHERE id > $1 AND balance_cents IS NULL
        ORDER BY id LIMIT 50
     ), converted AS (
       UPDATE accounts SET balance_cents = (accounts.balance * 100)::bigint
         FROM batch WHERE accounts.id = batch.id
     )
     SELECT max(id)::text AS last_id FROM batch`,
    [lastId],
  );
  if (rows[0].last_id === null) {
    break;
  }
  lastId = rows[0].last_id;
}

await client.end();
