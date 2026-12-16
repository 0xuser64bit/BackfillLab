// FIXED: lets a failed batch stop the process with a non-zero exit, so the
// job runner restarts the backfill. Every batch selects only rows that still
// need converting, so a restart skips batches that already committed.
import pg from "pg";

const batchSize = Number(process.env.BATCH_SIZE ?? "200");
const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  application_name: "backfill-invoice-cents",
});
await client.connect();
// Fail fast rather than queue behind application traffic: this backfill is
// safe to restart, a blocked invoices table is not.
await client.query("SET lock_timeout = '5s'; SET statement_timeout = '60s'");

let lastId = "0";
for (;;) {
  const { rows } = await client.query(
    `SELECT id FROM invoices
      WHERE id > $1 AND amount_cents IS NULL
      ORDER BY id LIMIT $2`,
    [lastId, batchSize],
  );
  if (rows.length === 0) {
    break;
  }
  const ids = rows.map((row) => row.id);
  await client.query(
    `UPDATE invoices SET amount_cents = round(amount * 100)::bigint
      WHERE id = ANY($1)`,
    [ids],
  );
  lastId = ids.at(-1);
}

await client.end();
