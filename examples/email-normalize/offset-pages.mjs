// BUGGY: pages through the users that still need normalizing with OFFSET.
// Each batch removes rows from that set, so the next OFFSET skips over rows
// that were never processed: about half the users are left behind, even
// without any interruption.
import pg from "pg";

const pageSize = 500;
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

for (let page = 0; ; page++) {
  const { rows } = await client.query(
    `SELECT id, email FROM users WHERE email_normalized IS NULL
      ORDER BY id LIMIT $1 OFFSET $2`,
    [pageSize, page * pageSize],
  );
  if (rows.length === 0) {
    break;
  }
  await client.query(
    `UPDATE users SET email_normalized = lower(trim(email))
      WHERE id = ANY($1)`,
    [rows.map((row) => row.id)],
  );
}

await client.end();
