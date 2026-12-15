// FIXED: inserts the credits and marks the users in one statement (a
// data-modifying CTE is a single transaction), so a batch is either fully
// done or not done at all. The migration also adds a unique index: a
// repeated grant is impossible even if this code changes later, or if two
// copies of the backfill run at once.
import pg from "pg";

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  application_name: "backfill-welcome-credits",
});
await client.connect();
await client.query("SET lock_timeout = '5s'; SET statement_timeout = '60s'");

let lastId = "0";
for (;;) {
  const { rows } = await client.query(
    `WITH batch AS (
       SELECT id FROM users
        WHERE id > $1 AND NOT credit_granted
        ORDER BY id LIMIT 250
     ), granted AS (
       INSERT INTO credits (user_id, amount, reason)
       SELECT id, 500, 'welcome' FROM batch
       -- Names the index it relies on: fails loudly if it is missing.
       ON CONFLICT (user_id) WHERE reason = 'welcome' DO NOTHING
     ), flagged AS (
       UPDATE users SET credit_granted = true
         FROM batch WHERE users.id = batch.id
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
