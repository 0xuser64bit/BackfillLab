import { describe, expect, it } from "vitest";
import { startWorkload } from "../../../src/engine/workload.ts";
import { createRandom } from "../../../src/shared/random.ts";
import { createTestDatabase } from "../../support/test-database.ts";

/** The values `random()` gave one workload worker, in order. */
async function drawn(seed: number): Promise<number[]> {
  const database = await createTestDatabase();
  const admin = await database.connect();
  await admin.query(
    "CREATE TABLE draws (n bigint GENERATED ALWAYS AS IDENTITY, value double precision)",
  );
  const workload = await startWorkload({
    settings: {
      statements: [
        { sql: "INSERT INTO draws (value) VALUES (random())", weight: 1 },
      ],
      workers: 1,
      pauseMs: 0,
    },
    connect: () => database.connect(),
    random: createRandom(seed, "workload:test"),
  });
  // Let it run a few statements.
  for (;;) {
    const { rows } = await admin.query<{ count: string }>(
      "SELECT count(*) FROM draws",
    );
    if (Number(rows[0]?.count) >= 5) {
      break;
    }
  }
  await workload.stop();
  const { rows } = await admin.query<{ value: number }>(
    "SELECT value FROM draws ORDER BY n LIMIT 5",
  );
  return rows.map((row) => row.value);
}

/** Each worker's first five statement kinds, sorted across workers. */
async function workerSequences(seed: number): Promise<string[]> {
  const database = await createTestDatabase();
  const admin = await database.connect();
  await admin.query(
    "CREATE TABLE log (n bigint GENERATED ALWAYS AS IDENTITY, pid integer NOT NULL, kind text NOT NULL)",
  );
  const workload = await startWorkload({
    settings: {
      statements: [
        {
          sql: "INSERT INTO log (pid, kind) VALUES (pg_backend_pid(), 'a')",
          weight: 1,
        },
        {
          sql: "INSERT INTO log (pid, kind) VALUES (pg_backend_pid(), 'b')",
          weight: 1,
        },
        {
          sql: "INSERT INTO log (pid, kind) VALUES (pg_backend_pid(), 'c')",
          weight: 2,
        },
      ],
      workers: 2,
      pauseMs: 5,
    },
    connect: () => database.connect(),
    random: createRandom(seed, "workload:test"),
  });
  try {
    for (;;) {
      const { rows } = await admin.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM (
           SELECT pid FROM log GROUP BY pid HAVING count(*) >= 5
         ) AS ready`,
      );
      if (Number(rows[0]?.count) >= 2) {
        break;
      }
    }
  } finally {
    await workload.stop();
  }
  const { rows } = await admin.query<{ kind: string }>(
    `SELECT kind FROM (
       SELECT pid, kind, row_number() OVER (PARTITION BY pid ORDER BY n) AS rn
         FROM log
     ) AS numbered
     WHERE rn <= 5
     ORDER BY pid, rn`,
  );
  const sequences: string[] = [];
  for (let start = 0; start < rows.length; start += 5) {
    sequences.push(
      rows
        .slice(start, start + 5)
        .map((row) => row.kind)
        .join(""),
    );
  }
  return sequences.sort();
}

describe("startWorkload", () => {
  it("seeds random() in its sessions, so the same seed draws the same values", async () => {
    const first = await drawn(7);
    const again = await drawn(7);
    const other = await drawn(8);

    expect(first).toHaveLength(5);
    expect(again).toEqual(first);
    expect(other).not.toEqual(first);
  });

  it("gives every worker a deterministic statement sequence", async () => {
    const first = await workerSequences(7);
    const again = await workerSequences(7);
    const other = await workerSequences(8);

    expect(first).toHaveLength(2);
    expect(again).toEqual(first);
    expect(other).not.toEqual(first);
  });
});
