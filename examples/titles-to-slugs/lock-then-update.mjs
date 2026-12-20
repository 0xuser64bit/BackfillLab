// BUGGY: locks the whole table first, "so nobody changes rows meanwhile",
// then writes every article's slug in one UPDATE inside that one
// transaction. The data comes out exactly right, which is the trap: staging
// has no other traffic, so the result looks perfect and every invariant
// holds. What it costs never shows up in the result. For as long as the
// conversion runs, application writes (and SELECT ... FOR UPDATE/SHARE) on
// articles queue behind the exclusive lock, while plain reads continue; one
// transaction holds and rewrites all 2,500 rows at once (row locks, a WAL
// burst, replicas falling behind at production size), and there is no commit
// boundary to restart from: an interrupted run starts over at the first row.
// Only BackfillLab's limits catch it.
import pg from "pg";

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

await client.query("BEGIN");
// "Nobody changes rows meanwhile": application writes (and SELECT ... FOR
// UPDATE/SHARE) wait behind this lock; plain reads still go through.
await client.query("LOCK TABLE articles IN EXCLUSIVE MODE");
await client.query(
  "UPDATE articles SET slug = lower(regexp_replace(title, '[^A-Za-z0-9]+', '-', 'g'))",
);
await client.query("COMMIT");

await client.end();
