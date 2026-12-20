// FIXED: no table lock, and every batch commits on its own. Keyset batches
// by id (WHERE id > $last) of 250 rows: one SELECT finds the batch's ids,
// then one UPDATE computes and writes its slugs inside the database as that
// batch's own short transaction, so application writes wait only briefly, and
// only on that batch's rows. Each batch selects only rows whose slug IS NULL,
// so a
// restart after any commit, a retry or a second run skips finished work and
// changes nothing. Only the ids cross between the database and the script;
// each slug is computed in the UPDATE itself, never from a value read
// earlier.
import pg from "pg";

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  application_name: "backfill-title-slugs",
});
await client.connect();
await client.query("SET lock_timeout = '5s'; SET statement_timeout = '60s'");

let lastId = "0";
for (;;) {
  const { rows } = await client.query(
    "SELECT id FROM articles WHERE id > $1 AND slug IS NULL ORDER BY id LIMIT 250",
    [lastId],
  );
  if (rows.length === 0) {
    break;
  }
  const ids = rows.map((row) => row.id);
  lastId = ids.at(-1);
  await client.query(
    `UPDATE articles
        SET slug = lower(regexp_replace(title, '[^A-Za-z0-9]+', '-', 'g'))
      WHERE id = ANY($1) AND slug IS NULL`,
    [ids],
  );
}

await client.end();
