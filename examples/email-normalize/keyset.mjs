// FIXED: pages by key (WHERE id > last ORDER BY id), so changing rows never
// shifts the pages, and each batch is one statement that only touches rows
// that still need it: safe to interrupt, restart and run again.
import pg from "pg";

const pageSize = 500;
const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  application_name: "backfill-email-normalized",
});
await client.connect();
await client.query("SET lock_timeout = '5s'; SET statement_timeout = '60s'");

// The cursor advances by the rows each batch selected, not the rows it
// updated: a row deleted meanwhile must not end the loop early.
let lastId = "0";
for (;;) {
  const { rows } = await client.query(
    `WITH page AS (
       SELECT id FROM users
        WHERE id > $1 AND email_normalized IS NULL
        ORDER BY id LIMIT $2
     ), normalized AS (
       UPDATE users SET email_normalized = lower(trim(users.email))
         FROM page WHERE users.id = page.id
     )
     SELECT max(id)::text AS last_id FROM page`,
    [lastId, pageSize],
  );
  if (rows[0].last_id === null) {
    break;
  }
  lastId = rows[0].last_id;
}

await client.end();
