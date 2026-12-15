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

describe("startWorkload", () => {
  it("seeds random() in its sessions, so the same seed draws the same values", async () => {
    const first = await drawn(7);
    const again = await drawn(7);
    const other = await drawn(8);

    expect(first).toHaveLength(5);
    expect(again).toEqual(first);
    expect(other).not.toEqual(first);
  });
});
