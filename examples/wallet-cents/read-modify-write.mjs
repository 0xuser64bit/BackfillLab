// BUGGY under concurrent writes: reads balances, converts them in the
// application, then writes the results back. A payment that lands between
// the read and the write is overwritten with a stale value (a lost update).
// Every interruption is harmless (each write is absolute and idempotent),
// so only the concurrent-writes trial catches it.
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

for (;;) {
  const { rows } = await client.query(
    "SELECT id, balance FROM accounts WHERE balance_cents IS NULL ORDER BY id LIMIT 50",
  );
  if (rows.length === 0) {
    break;
  }
  // Stands in for application-side work (validation, logging, an API call).
  await sleep(20);
  await client.query(
    `UPDATE accounts AS a SET balance_cents = c.cents
       FROM unnest($1::bigint[], $2::bigint[]) AS c(id, cents)
      WHERE a.id = c.id`,
    [
      rows.map((row) => row.id),
      rows.map((row) => Math.round(Number(row.balance) * 100)),
    ],
  );
}

await client.end();
