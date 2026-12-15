// UNSAFE: converts prices from dollars to cents in place, in batches, and
// remembers where it stopped so it can resume after a failure.
//
// The bug: the batch and the checkpoint are committed separately. If the
// process dies after a batch commits but before its checkpoint does, the
// restart converts that batch a second time (dollars x 10,000).
import pg from "pg";

const batchSize = Number(process.env.BATCH_SIZE ?? "250");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

await client.query(
  "CREATE TABLE IF NOT EXISTS backfill_progress (name text PRIMARY KEY, last_id bigint NOT NULL)",
);
await client.query(
  "INSERT INTO backfill_progress VALUES ('prices_to_cents', 0) ON CONFLICT DO NOTHING",
);

for (;;) {
  const progress = await client.query(
    "SELECT last_id FROM backfill_progress WHERE name = 'prices_to_cents'",
  );
  const batch = await client.query(
    "SELECT id FROM products WHERE id > $1 ORDER BY id LIMIT $2",
    [progress.rows[0].last_id, batchSize],
  );
  if (batch.rows.length === 0) {
    break;
  }
  const ids = batch.rows.map((row) => row.id);
  await client.query(
    "UPDATE products SET price = price * 100 WHERE id = ANY($1)",
    [ids],
  );
  await client.query(
    "UPDATE backfill_progress SET last_id = $1 WHERE name = 'prices_to_cents'",
    [ids.at(-1)],
  );
}

await client.end();
