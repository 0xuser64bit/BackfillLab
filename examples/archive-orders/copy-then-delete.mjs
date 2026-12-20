// BUGGY: copies a batch of old orders into the archive, then deletes them
// from the live table, in two separate transactions. Interrupted between
// the two, the restart selects the same orders, still live, and copies them
// again: the archive's primary key rejects every attempt, so the job never
// finishes and those orders stay both live and archived. Without that key,
// the archive would silently hold them twice. ON CONFLICT DO NOTHING on the
// copy would get past the restarts, but an order changed between the copy
// and the delete would still be archived as it was before the change.
import pg from "pg";

const CUTOFF = "2024-01-01T00:00:00Z";

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

for (;;) {
  const { rows } = await client.query(
    "SELECT id FROM orders WHERE placed_at < $1 ORDER BY id LIMIT 250",
    [CUTOFF],
  );
  if (rows.length === 0) {
    break;
  }
  const ids = rows.map((row) => row.id);
  await client.query(
    `INSERT INTO orders_archive (id, customer_id, total_cents, placed_at)
     SELECT id, customer_id, total_cents, placed_at
       FROM orders WHERE id = ANY($1)`,
    [ids],
  );
  await client.query("DELETE FROM orders WHERE id = ANY($1)", [ids]);
}

await client.end();
