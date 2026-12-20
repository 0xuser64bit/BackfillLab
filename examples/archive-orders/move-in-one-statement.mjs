// FIXED: deletes a batch from the live table and inserts exactly the rows it
// deleted into the archive, in one statement (a data-modifying CTE is a
// single transaction). A batch is either fully moved or not moved at all,
// so a restart finds only orders that are still live and not yet archived.
// RETURNING archives each order exactly as it was deleted. The deletes are
// the record of progress, so starting again from id 0 is correct; the id
// cursor only saves rescanning deleted rows that are not vacuumed yet.
import pg from "pg";

const CUTOFF = "2024-01-01T00:00:00Z";

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  application_name: "backfill-archive-orders",
});
await client.connect();
await client.query("SET lock_timeout = '5s'; SET statement_timeout = '60s'");

let lastId = "0";
for (;;) {
  const { rows } = await client.query(
    `WITH batch AS (
       SELECT id FROM orders
        WHERE id > $1 AND placed_at < $2
        ORDER BY id LIMIT 250
     ), moved AS (
       -- Repeats the cutoff: if a row changes while the DELETE waits for
       -- its lock, only this WHERE clause is checked again, not the batch's.
       DELETE FROM orders USING batch
        WHERE orders.id = batch.id AND orders.placed_at < $2
       RETURNING orders.id, orders.customer_id, orders.total_cents,
                 orders.placed_at
     ), archived AS (
       INSERT INTO orders_archive (id, customer_id, total_cents, placed_at)
       SELECT id, customer_id, total_cents, placed_at FROM moved
     )
     SELECT max(id)::text AS last_id FROM batch`,
    [lastId, CUTOFF],
  );
  if (rows[0].last_id === null) {
    break;
  }
  lastId = rows[0].last_id;
}

await client.end();
