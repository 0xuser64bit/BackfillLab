// BUGGY: inserts a batch of credits, then marks those users as done, in two
// separate transactions. Interrupted between the two, the restart finds the
// users still unmarked and credits them again.
import pg from "pg";

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

for (;;) {
  const { rows } = await client.query(
    "SELECT id FROM users WHERE NOT credit_granted ORDER BY id LIMIT 250",
  );
  if (rows.length === 0) {
    break;
  }
  const ids = rows.map((row) => row.id);
  await client.query(
    `INSERT INTO credits (user_id, amount, reason)
     SELECT id, 500, 'welcome' FROM unnest($1::bigint[]) AS id`,
    [ids],
  );
  await client.query(
    "UPDATE users SET credit_granted = true WHERE id = ANY($1)",
    [ids],
  );
}

await client.end();
