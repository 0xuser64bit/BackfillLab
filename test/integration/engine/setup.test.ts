import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { execPath } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { DatabaseManager } from "../../../src/database/manager.ts";
import { applySetup } from "../../../src/engine/setup.ts";
import type { PreparedStep, Scenario } from "../../../src/scenario/scenario.ts";
import { createTestDatabaseManager } from "../../support/postgres-server.ts";

const FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../fixtures/backfills",
);

function scenario(schema: PreparedStep[], seed: PreparedStep[] = []): Scenario {
  return {
    name: "setup",
    description: undefined,
    file: join(FIXTURES, "setup.scenario.ts"),
    directory: FIXTURES,
    schema,
    seed,
    backfill: {
      command: [execPath, "--version"],
      cwd: FIXTURES,
      env: {},
      inheritEnv: [],
      timeoutMs: 10_000,
    },
    invariants: [],
    faults: { trials: 0, kinds: [], maxRestarts: 0 },
    rerun: false,
    concurrentWrites: undefined,
    compare: { ignoreTables: [], ignoreColumns: {} },
    limits: {
      maxRowsPerCommit: undefined,
      maxTransactionDurationMs: undefined,
      forbidBlockingLocks: false,
    },
    postgres: { image: "unused" },
  };
}

const RANDOM_PRODUCTS = scenario(
  [
    {
      kind: "sql",
      sql: "CREATE TABLE products (id integer PRIMARY KEY, name text, price numeric)",
      source: "schema.sql",
    },
  ],
  [
    {
      kind: "sql",
      sql: "INSERT INTO products SELECT n, md5(random()::text), round((random() * 100)::numeric, 2) FROM generate_series(1, 20) AS n",
      source: "seed.sql",
    },
  ],
);

async function setUp(
  manager: DatabaseManager,
  tested: Scenario,
  seed: number,
): Promise<unknown[]> {
  const database = await manager.createDatabase("template");
  await applySetup({
    manager,
    database,
    scenario: tested,
    seed,
    environment: {},
  });
  const client = await manager.connect(database, "app");
  try {
    const table = tested.schema.some((step) => step.kind === "command")
      ? "setup_environment"
      : "products ORDER BY id";
    const { rows } = await client.query(`SELECT * FROM ${table}`);
    return rows;
  } finally {
    await client.end();
  }
}

describe("applySetup", () => {
  it("generates the same random seed data for the same seed, and different data for another", async () => {
    const manager = await createTestDatabaseManager();

    const first = await setUp(manager, RANDOM_PRODUCTS, 42);
    const again = await setUp(manager, RANDOM_PRODUCTS, 42);
    const other = await setUp(manager, RANDOM_PRODUCTS, 43);

    expect(first).toHaveLength(20);
    expect(again).toEqual(first);
    expect(other).not.toEqual(first);
  });

  it("runs command steps in the scenario directory with the seed and the database", async () => {
    const manager = await createTestDatabaseManager();
    const tested = scenario([
      {
        kind: "command",
        command: [execPath, "record-environment.mjs"],
        env: {},
        source: "node record-environment.mjs",
      },
    ]);

    const rows = await setUp(manager, tested, 7);

    expect(rows).toEqual([
      { seed: "7", directory: realpathSync(FIXTURES), trial: "setup" },
    ]);
  });

  it("reports a failing command step with its exit status and output", async () => {
    const manager = await createTestDatabaseManager();
    const tested = scenario([
      {
        kind: "command",
        command: [execPath, "record-environment.mjs"],
        env: { FAIL: "1" },
        source: "node record-environment.mjs",
      },
    ]);

    await expect(setUp(manager, tested, 1)).rejects.toMatchObject({
      code: "SCENARIO_SETUP_FAILED",
      message:
        'Scenario "setup": schema step node record-environment.mjs failed (exit 5):\nmigration failed: relation already exists',
    });
  });
});
