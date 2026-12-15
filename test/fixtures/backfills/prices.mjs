// A batched backfill used by the engine's integration tests. It multiplies
// product prices by 100 in batches and records progress in a checkpoint
// table.
//
// - MODE=unsafe commits the batch and the checkpoint separately (a crash in
//   between re-applies the batch on restart); MODE=safe commits both in one
//   transaction.
// - BATCH_SIZE sets the batch size; FAULT_BATCH_SIZE overrides it in fault
//   trials (whose BACKFILLLAB_TRIAL looks like crash@3), so they make fewer
//   commits than the clean run.
// - CHECKPOINT=none ignores the stored checkpoint and always starts over, so
//   running it twice applies every batch twice.
// - FAIL_ON_TRIAL=<trial> exits with status 4 in that trial.
// - ALTER=1 takes an ACCESS EXCLUSIVE lock on products.
import pg from "pg";

const trial = process.env.BACKFILLLAB_TRIAL ?? "";
if (process.env.FAIL_ON_TRIAL === trial) {
  process.stderr.write(`failing on purpose in trial ${trial}\n`);
  process.exit(4);
}

const mode = process.env.MODE ?? "safe";
const batchSize = Number(
  (trial.includes("@") ? process.env.FAULT_BATCH_SIZE : undefined) ??
    process.env.BATCH_SIZE ??
    "10",
);
const useCheckpoint = process.env.CHECKPOINT !== "none";
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

await client.query(
  "CREATE TABLE IF NOT EXISTS backfill_progress (id integer PRIMARY KEY, last_id integer NOT NULL)",
);
await client.query(
  "INSERT INTO backfill_progress VALUES (1, 0) ON CONFLICT DO NOTHING",
);
if (process.env.ALTER === "1") {
  await client.query("ALTER TABLE products ALTER COLUMN name SET DEFAULT ''");
}

let lastId = 0;
for (;;) {
  if (useCheckpoint) {
    const progress = await client.query(
      "SELECT last_id FROM backfill_progress WHERE id = 1",
    );
    lastId = progress.rows[0].last_id;
  }
  const batch = await client.query(
    "SELECT id FROM products WHERE id > $1 ORDER BY id LIMIT $2",
    [lastId, batchSize],
  );
  if (batch.rows.length === 0) {
    break;
  }
  const ids = batch.rows.map((row) => row.id);
  if (mode === "safe") {
    await client.query("BEGIN");
  }
  await client.query(
    "UPDATE products SET price = price * 100 WHERE id = ANY($1)",
    [ids],
  );
  await client.query("UPDATE backfill_progress SET last_id = $1 WHERE id = 1", [
    ids.at(-1),
  ]);
  if (mode === "safe") {
    await client.query("COMMIT");
  }
  lastId = ids.at(-1);
}

await client.end();
process.stdout.write("done\n");
