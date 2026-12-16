// BUGGY: when a batch statement fails, the error is logged and swallowed
// while the cursor still moves past the rows it was meant to convert. A
// dropped connection kills the next query and restarts the job, but a
// statement or lock timeout leaves the connection alive: the process exits
// 0, is never restarted, and those rows stay unconverted forever.
import pg from "pg";

const batchSize = Number(process.env.BATCH_SIZE ?? "200");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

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
  try {
    await client.query(
      `UPDATE invoices SET amount_cents = round(amount * 100)::bigint
        WHERE id = ANY($1)`,
      [ids],
    );
  } catch (error) {
    process.stderr.write(`batch failed, continuing: ${error.message}\n`);
  }
  lastId = ids.at(-1);
}

await client.end();
