// A setup command used by the engine's integration tests: records what
// BackfillLab passed to it in a table, or fails when FAIL=1.
import pg from "pg";

if (process.env.FAIL === "1") {
  process.stderr.write("migration failed: relation already exists\n");
  process.exit(5);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
await client.query(
  "CREATE TABLE setup_environment (seed text, directory text, trial text)",
);
await client.query("INSERT INTO setup_environment VALUES ($1, $2, $3)", [
  process.env.BACKFILLLAB_SEED,
  process.cwd(),
  process.env.BACKFILLLAB_TRIAL,
]);
await client.end();
