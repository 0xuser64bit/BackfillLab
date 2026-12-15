// SAFE: writes cents into a new column, only where it is still empty, in
// key-ordered batches. Each batch is a single statement, so it happens
// completely or not at all, and running it again changes nothing:
// interruptions are harmless.
//
// While it runs, the application must also write price_cents whenever it
// changes a price (or a trigger must), or rows converted earlier go stale.
// A concurrentWrites trial in the scenario would show exactly that.
import pg from "pg";

const batchSize = Number(process.env.BATCH_SIZE ?? "250");
const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  application_name: "backfill-price-cents",
});
await client.connect();
// Fail fast rather than queue behind application transactions: this
// backfill is safe to restart, a blocked products table is not.
await client.query("SET lock_timeout = '5s'; SET statement_timeout = '60s'");

// The cursor advances by the rows each batch selected, so no batch rescans
// finished rows, and a row deleted meanwhile cannot end the loop early.
let lastId = "0";
for (;;) {
  const { rows } = await client.query(
    `WITH batch AS (
       SELECT id FROM products
        WHERE id > $1 AND price_cents IS NULL
        ORDER BY id LIMIT $2
     ), converted AS (
       UPDATE products SET price_cents = (products.price * 100)::bigint
         FROM batch WHERE products.id = batch.id
     )
     SELECT max(id)::text AS last_id FROM batch`,
    [lastId, batchSize],
  );
  if (rows[0].last_id === null) {
    break;
  }
  lastId = rows[0].last_id;
}

await client.end();
