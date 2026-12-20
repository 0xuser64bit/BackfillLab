import { dirname, join } from "node:path";
import { execPath } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { DatabaseManager } from "../../../src/database/manager.ts";
import { planTrials } from "../../../src/engine/plan.ts";
import {
  type RunEvent,
  runScenario,
  type ScenarioRunOptions,
} from "../../../src/engine/run-scenario.ts";
import { FAULT_KINDS } from "../../../src/scenario/definition.ts";
import type { Scenario } from "../../../src/scenario/scenario.ts";
import { createTestDatabaseManager } from "../../support/postgres-server.ts";
import { createTestDatabase } from "../../support/test-database.ts";

const FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../fixtures/backfills",
);

const PRODUCTS = `
  CREATE TABLE products (id integer PRIMARY KEY, name text NOT NULL, price numeric(12, 2) NOT NULL);
`;
const SEED = `
  INSERT INTO products SELECT id, 'product ' || id, id * 1.25 FROM generate_series(1, 30) AS id;
`;

function scenario(overrides: Partial<Scenario> = {}): Scenario {
  return {
    name: "prices",
    description: undefined,
    file: join(FIXTURES, "prices.scenario.ts"),
    directory: FIXTURES,
    schema: [{ kind: "sql", sql: PRODUCTS, source: "inline SQL" }],
    seed: [{ kind: "sql", sql: SEED, source: "inline SQL" }],
    backfill: {
      command: [execPath, join(FIXTURES, "prices.mjs")],
      cwd: FIXTURES,
      env: { MODE: "safe", BATCH_SIZE: "10" },
      inheritEnv: [],
      // Well below the test timeout, so a hung backfill fails readably.
      timeoutMs: 10_000,
    },
    invariants: [
      {
        name: "prices are in cents",
        kind: "violations",
        sql: "SELECT id FROM products WHERE price <> id * 125",
        skipUnderConcurrentWrites: false,
      },
      {
        name: "no product lost",
        kind: "preserved",
        sql: "SELECT count(*) FROM products",
        skipUnderConcurrentWrites: false,
      },
    ],
    faults: {
      trials: 6,
      kinds: [...FAULT_KINDS],
      maxRestarts: 3,
    },
    rerun: true,
    concurrentWrites: undefined,
    compare: { ignoreTables: [], ignoreColumns: {} },
    limits: {
      maxRowsPerCommit: undefined,
      maxTransactionDurationMs: undefined,
      forbidBlockingLocks: false,
    },
    postgres: { image: "unused" },
    ...overrides,
  };
}

function backfill(
  env: Record<string, string>,
  command?: Scenario["backfill"]["command"],
): Scenario["backfill"] {
  return {
    ...scenario().backfill,
    env: { MODE: "safe", BATCH_SIZE: "10", ...env },
    ...(command === undefined ? {} : { command }),
  };
}

/** A backfill that writes a line and then waits forever. */
const IDLE = [
  execPath,
  "--eval",
  "process.stdout.write('started\\n'); setInterval(() => {}, 1000);",
] as const;

let lastManager: DatabaseManager | undefined;

async function run(
  tested: Scenario,
  options: Partial<ScenarioRunOptions> = {},
) {
  const manager = await createTestDatabaseManager();
  lastManager = manager;
  return runScenario({
    manager,
    scenario: tested,
    seed: 42,
    environment: {},
    parallelism: 4,
    ...options,
  });
}

/**
 * Databases and sessions of the last run's application role: runScenario
 * must drop and end them all, before the test's manager would.
 */
async function leftovers(): Promise<{ databases: string[]; sessions: number }> {
  const database = await createTestDatabase();
  const client = await database.connect();
  const role = lastManager?.appRole.name;
  const databases = await client.query<{ datname: string }>(
    "SELECT datname FROM pg_database WHERE datdba = (SELECT oid FROM pg_roles WHERE rolname = $1)",
    [role],
  );
  const sessions = await client.query<{ count: string }>(
    "SELECT count(*) FROM pg_stat_activity WHERE usename = $1",
    [role],
  );
  return {
    databases: databases.rows.map((row) => row.datname),
    sessions: Number(sessions.rows[0]?.count),
  };
}

const NOTHING_LEFT = { databases: [], sessions: 0 };

/** A backfill that connects the way libpq tools do and only reads. */
const READ_ONLY = [
  execPath,
  "--input-type=module",
  "--eval",
  "import pg from 'pg'; const client = new pg.Client(); await client.connect(); await client.query('SELECT count(*) FROM products'); await client.end();",
] as const;

describe("runScenario", () => {
  it("passes a backfill that commits each batch with its checkpoint", async () => {
    const events: RunEvent[] = [];

    const result = await run(scenario(), {
      onEvent: (event) => events.push(event),
    });

    expect(result.error).toBeUndefined();
    expect(result.passed).toBe(true);
    expect(result.notes).toEqual([]);
    const planned = planTrials({
      commits: 5,
      trials: 6,
      kinds: FAULT_KINDS,
      rerun: true,
      concurrentWrites: false,
      seed: 42,
      scenario: "prices",
      exhaustive: false,
    });
    expect(result.trials.map((trial) => [trial.id, trial.passed])).toEqual([
      ["clean", true],
      ...planned.map((trial) => [trial.id, true]),
    ]);
    // Every fault struck on the first attempt and the backfill recovered
    // on the second, so a passing fault trial proves the fault happened.
    const faultTrials = result.trials.filter((trial) => trial.kind === "fault");
    expect(new Set(faultTrials.map((trial) => trial.fault?.kind))).toEqual(
      new Set(FAULT_KINDS),
    );
    for (const trial of faultTrials) {
      expect(trial.fault?.struck, trial.id).toBe(true);
      expect(
        trial.execution.attempts.map((attempt) => attempt.struck),
        trial.id,
      ).toEqual([true, false]);
    }
    // CREATE TABLE and the checkpoint row, then one commit per batch of ten
    // products plus their checkpoint update.
    expect(result.trials[0]?.execution).toMatchObject({
      outcome: "completed",
      commits: 5,
      rowsWritten: 1 + 3 * 11,
    });
    expect(
      events.flatMap((event) =>
        event.type === "phase" ? [[event.phase, event.trials]] : [],
      ),
    ).toEqual([
      ["setup", undefined],
      ["clean-runs", undefined],
      ["trials", planned.length],
      ["cleanup", undefined],
    ]);
    expect(
      events.filter((event) => event.type === "trial-finished"),
    ).toHaveLength(planned.length);
    expect(result.comparison?.tables.map((table) => table.name)).toEqual([
      "public.backfill_progress",
      "public.products",
    ]);
    expect(await leftovers()).toEqual(NOTHING_LEFT);
  });

  it("restarts after a crash and records every attempt", async () => {
    const result = await run(scenario(), { only: ["crash@3"] });

    const trial = result.trials.find((candidate) => candidate.id === "crash@3");
    expect(trial).toMatchObject({
      kind: "fault",
      passed: true,
      fault: { kind: "crash", commit: 3, struck: true },
      execution: { outcome: "completed" },
    });
    expect(
      trial?.execution.attempts.map((attempt) => ({
        attempt: attempt.attempt,
        killed: attempt.result.killed,
        exitCode: attempt.result.exitCode,
        struck: attempt.struck,
      })),
    ).toEqual([
      { attempt: 1, killed: true, exitCode: null, struck: true },
      { attempt: 2, killed: false, exitCode: 0, struck: false },
    ]);
  });

  it("stops restarting after faults.maxRestarts", async () => {
    const result = await run(
      scenario({ faults: { ...scenario().faults, maxRestarts: 0 } }),
      { only: ["crash@3"] },
    );

    const trial = result.trials[1];
    expect(trial?.execution.attempts).toHaveLength(1);
    expect(trial?.failures[0]).toEqual({
      check: "execution",
      message: "the backfill failed (signal SIGKILL)",
    });
  });

  it("catches a batch applied twice when the checkpoint commits separately", async () => {
    const result = await run(
      scenario({ backfill: backfill({ MODE: "unsafe" }) }),
      // Commit 3 is the first batch; commit 4 is its checkpoint.
      { only: ["crash@3", "crash@4"] },
    );

    expect(result.passed).toBe(false);
    const [clean, crashBeforeCheckpoint, crashAfterCheckpoint] = result.trials;
    expect(clean?.passed).toBe(true);
    expect(crashAfterCheckpoint).toMatchObject({
      id: "crash@4",
      passed: true,
      fault: { struck: true },
    });
    expect(crashBeforeCheckpoint).toMatchObject({
      id: "crash@3",
      passed: false,
      failures: [
        {
          check: "state",
          message:
            "the final state differs from the clean run in 1 table (public.products)",
        },
        {
          check: "invariant",
          message: 'invariant "prices are in cents" failed: 10 rows violate it',
        },
      ],
    });
    const products = crashBeforeCheckpoint?.state?.tables.find(
      (table) => table.table === "public.products",
    );
    expect(products?.difference).toMatchObject({
      changed: 10,
      notApplied: 0,
      missing: 0,
      extra: 0,
    });
    expect(products?.difference?.samples[0]).toEqual({
      kind: "changed",
      key: "id=1",
      cause: "diverged",
      columns: [
        {
          column: "price",
          expected: "125.00",
          actual: "12500.00",
          original: "1.25",
        },
      ],
    });
  });

  it("strikes ambiguous commits and connection losses at the planned commit", async () => {
    // An ambiguous commit of the batch, and a lost connection before its
    // checkpoint commits, both leave the batch applied without its
    // checkpoint: the restart applies it again.
    const result = await run(
      scenario({ backfill: backfill({ MODE: "unsafe" }) }),
      { only: ["ambiguous-commit@3", "connection-loss@4"] },
    );

    for (const id of ["ambiguous-commit@3", "connection-loss@4"]) {
      const trial = result.trials.find((candidate) => candidate.id === id);
      expect(trial, id).toMatchObject({
        passed: false,
        fault: { struck: true },
      });
      expect(
        trial?.execution.attempts.map((attempt) => attempt.struck),
      ).toEqual([true, false]);
      expect(
        trial?.state?.tables.find((table) => table.table === "public.products")
          ?.difference,
        id,
      ).toMatchObject({ changed: 10, notApplied: 0 });
    }
  });

  it("fails a statement with a timeout error and lets a restart recover", async () => {
    for (const kind of ["statement-timeout", "lock-timeout"] as const) {
      const result = await run(scenario(), { only: [`${kind}@3`] });
      const trial = result.trials.find(
        (candidate) => candidate.id === `${kind}@3`,
      );

      expect(trial, kind).toMatchObject({
        kind: "fault",
        passed: true,
        fault: { kind, commit: 3, struck: true },
        execution: { outcome: "completed" },
      });
      expect(
        trial?.execution.attempts.map((attempt) => ({
          exitCode: attempt.result.exitCode,
          killed: attempt.result.killed,
          struck: attempt.struck,
        })),
        kind,
      ).toEqual([
        { exitCode: 1, killed: false, struck: true },
        { exitCode: 0, killed: false, struck: false },
      ]);
      expect(trial?.observations.errors, kind).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: kind === "statement-timeout" ? "57014" : "55P03",
            count: 1,
          }),
        ]),
      );
      expect(trial?.fault?.trigger, kind).toContain("UPDATE products");
    }
  });

  it("fails the rerun of a backfill that does not remember its progress", async () => {
    const result = await run(
      scenario({ backfill: backfill({ CHECKPOINT: "none" }) }),
      { only: ["rerun"] },
    );

    const rerun = result.trials.find((trial) => trial.id === "rerun");
    expect(rerun).toMatchObject({ kind: "rerun", passed: false });
    const products = rerun?.state?.tables.find(
      (table) => table.table === "public.products",
    );
    expect(products?.difference).toMatchObject({
      changed: 30,
      notApplied: 0,
    });
    // The rerun starts from the clean run's result, so that is what the
    // row looked like before the rerun changed it.
    expect(products?.difference?.samples[0]?.columns).toEqual([
      {
        column: "price",
        expected: "125.00",
        actual: "12500.00",
        original: "125.00",
      },
    ]);
  });

  it("reports a fault that never strikes because the trial made fewer commits", async () => {
    const result = await run(
      scenario({ backfill: backfill({ FAULT_BATCH_SIZE: "30" }) }),
      { only: ["crash@5"] },
    );

    const trial = result.trials[1];
    expect(trial).toMatchObject({
      id: "crash@5",
      passed: true,
      fault: { kind: "crash", commit: 5, struck: false },
    });
    expect(trial?.fault?.atMs).toBeUndefined();
    expect(trial?.execution.attempts).toHaveLength(1);
    expect(result.notes).toEqual([
      "The fault in crash@5 was never reached: that run of the backfill made fewer write commits than the clean run's 5, so it says nothing about that commit.",
    ]);
  });

  it("reports a backfill that fails without any fault and runs nothing else", async () => {
    const result = await run(
      scenario({
        backfill: backfill({}, [execPath, "--eval", "process.exit(3)"]),
      }),
    );

    expect(result.passed).toBe(false);
    expect(result.trials.map((trial) => trial.id)).toEqual(["clean"]);
    // Invariants still describe the state the failed run left behind.
    expect(result.trials[0]?.failures).toEqual([
      { check: "execution", message: "the backfill failed (exit status 3)" },
      {
        check: "invariant",
        message: 'invariant "prices are in cents" failed: 30 rows violate it',
      },
    ]);
    expect(result.notes).toEqual([
      "No other trials ran because the backfill failed without any fault.",
    ]);
  });

  it("runs nothing else when the clean run already breaks an invariant", async () => {
    const result = await run(
      scenario({
        invariants: [
          {
            name: "prices are still in dollars",
            kind: "violations",
            sql: "SELECT id FROM products WHERE price <> id * 1.25",
            skipUnderConcurrentWrites: false,
          },
        ],
      }),
    );

    expect(result.passed).toBe(false);
    expect(result.trials.map((trial) => trial.id)).toEqual(["clean"]);
    expect(result.trials[0]?.failures).toEqual([
      {
        check: "invariant",
        message:
          'invariant "prices are still in dollars" failed: 30 rows violate it',
      },
    ]);
    expect(result.notes).toEqual([
      "No other trials ran because the clean run already fails its checks: fix that first, then interruptions can be judged.",
    ]);
    expect(await leftovers()).toEqual(NOTHING_LEFT);
  });

  it("stops when a second clean run ends differently from the first", async () => {
    const result = await run(
      scenario({ backfill: backfill({ FAIL_ON_TRIAL: "calibration" }) }),
    );

    expect(result.passed).toBe(false);
    expect(result.comparison).toBeDefined();
    expect(result.trials.map((trial) => trial.id)).toEqual(["clean"]);
    expect(result.trials[0]?.failures).toEqual([
      {
        check: "execution",
        message:
          "a second clean run failed (exit status 4), so the backfill does not behave the same way twice",
      },
    ]);
    expect(result.notes).toEqual([
      "No other trials ran because two clean runs of the backfill ended differently.",
    ]);
  });

  it("reports a backfill that cannot be started", async () => {
    const result = await run(
      scenario({
        backfill: backfill({}, [join(FIXTURES, "does-not-exist")]),
      }),
    );

    expect(result.trials[0]?.failures[0]?.message).toMatch(
      /^the backfill could not be started: .*ENOENT/,
    );
  });

  it("times out a backfill that hangs", async () => {
    const result = await run(
      scenario({ backfill: { ...backfill({}, IDLE), timeoutMs: 1000 } }),
    );

    expect(result.trials[0]?.failures[0]).toEqual({
      check: "execution",
      message: "the backfill timed out after 1s",
    });
  });

  it("stops and drops every database when interrupted", async () => {
    const controller = new AbortController();

    await expect(
      run(scenario({ backfill: backfill({}, IDLE) }), {
        signal: controller.signal,
        onOutput: (_trial, _stream, text) => {
          if (text.includes("started")) {
            controller.abort();
          }
        },
      }),
    ).rejects.toMatchObject({ code: "RUN_INTERRUPTED" });
    expect(await leftovers()).toEqual(NOTHING_LEFT);
  });

  it("reports setup failures as a scenario error with the failing line", async () => {
    const result = await run(
      scenario({
        seed: [
          {
            kind: "sql",
            sql: "INSERT INTO products VALUES (1, 'a', 1);\nINSERT INTO missing VALUES (1);",
            source: "seed.sql",
          },
        ],
      }),
    );

    expect(result).toMatchObject({ passed: false, trials: [] });
    expect(result.error).toEqual({
      code: "SCENARIO_SETUP_FAILED",
      message:
        'Scenario "prices": seed step seed.sql failed: relation "missing" does not exist (SQLSTATE 42P01) at line 2: INSERT INTO missing VALUES (1);',
    });
    expect(await leftovers()).toEqual(NOTHING_LEFT);
  });

  it("starts every trial from the template's data", async () => {
    const randomSeed = `INSERT INTO products
      SELECT id, md5(random()::text), round((random() * 100)::numeric, 2)
        FROM generate_series(1, 30) AS id;`;
    const tested = scenario({
      seed: [{ kind: "sql", sql: randomSeed, source: "inline SQL" }],
      invariants: [],
      faults: { ...scenario().faults, trials: 2 },
    });

    const result = await run(tested);

    // Random seed data is generated once, so every trial matches the clean
    // run and two clean runs agree on every column.
    expect(result.passed).toBe(true);
    expect(result.comparison?.exclusions).toEqual([]);
  });

  it("rejects trial ids that are not in the scenario", async () => {
    const result = await run(scenario(), { only: ["crash@99"] });

    expect(result.error).toEqual({
      code: "RUN_UNKNOWN_TRIAL",
      message:
        'Scenario "prices" has no trial "crash@99". Trials are clean, rerun, or a fault as <kind>@<commit> with a commit from 1 to 5, for example crash@1.',
    });
    expect(await leftovers()).toEqual(NOTHING_LEFT);
  });

  it("runs a trial named twice only once", async () => {
    const result = await run(scenario(), {
      only: ["rerun", "rerun", "clean"],
    });

    expect(result.trials.map((trial) => trial.id)).toEqual(["clean", "rerun"]);
  });

  it("plans every fault kind at every commit when exhaustive", async () => {
    const result = await run(scenario({ rerun: false }), { exhaustive: true });

    expect(
      result.trials.filter((trial) => trial.kind === "fault"),
    ).toHaveLength(FAULT_KINDS.length * 5);
    expect(result.passed).toBe(true);
  });

  it("notes a backfill with no write commits and compare names that match nothing", async () => {
    const result = await run(
      scenario({
        backfill: backfill({}, READ_ONLY),
        invariants: [],
        compare: { ignoreTables: ["public.nope"], ignoreColumns: {} },
      }),
    );

    expect(result.error).toBeUndefined();
    expect(result.notes).toEqual([
      "The clean run made no write commits, so there was nothing to interrupt.",
      "compare settings name public.nope, which the clean run does not have.",
    ]);
  });

  it("refuses to pass a backfill that never connected to the database it was given", async () => {
    const result = await run(
      scenario({
        backfill: backfill({}, [execPath, "--eval", "process.exit(0)"]),
      }),
    );

    expect(result.passed).toBe(false);
    expect(result.error?.code).toBe("SCENARIO_NOT_CONNECTED");
    expect(result.error?.message).toContain(
      "the backfill never connected to the database BackfillLab provided",
    );
    expect(await leftovers()).toEqual(NOTHING_LEFT);
  });

  it("refuses to pass a backfill whose writes it cannot see", async () => {
    const result = await run(
      scenario({
        schema: [
          ...scenario().schema,
          {
            kind: "sql",
            sql: "CREATE FUNCTION to_cents() RETURNS void LANGUAGE sql AS 'UPDATE products SET price = price * 100'",
            source: "inline SQL",
          },
        ],
        backfill: backfill({}, [
          execPath,
          "--input-type=module",
          "--eval",
          "import pg from 'pg'; const client = new pg.Client(); await client.connect(); await client.query('SELECT to_cents()'); await client.end();",
        ]),
      }),
    );

    expect(result.error).toEqual({
      code: "SCENARIO_WRITES_NOT_SEEN",
      message:
        'Scenario "prices": the backfill changed public.products, but none of its statements was a write BackfillLab can interrupt. Writes made inside a function called with SELECT are invisible to it: call a procedure with CALL, or send the batch\'s statements directly.',
    });
  });

  it("evaluates invariants under concurrent application writes", async () => {
    const result = await run(
      scenario({
        faults: { ...scenario().faults, trials: 0 },
        rerun: false,
        invariants: [
          {
            name: "names are never empty",
            kind: "violations",
            sql: "SELECT id FROM products WHERE name = ''",
            skipUnderConcurrentWrites: false,
          },
          ...scenario().invariants,
        ],
        concurrentWrites: {
          statements: [
            {
              sql: "UPDATE products SET name = 'renamed ' || id WHERE id = 1",
              weight: 1,
            },
          ],
          workers: 2,
          pauseMs: 1,
        },
      }),
    );

    const concurrent = result.trials.find((trial) => trial.id === "concurrent");
    expect(concurrent).toMatchObject({
      kind: "concurrent",
      passed: true,
      stateSkipped:
        "application writes change the data, so it cannot equal the clean run",
    });
    expect(concurrent?.invariants.map((invariant) => invariant.status)).toEqual(
      ["passed", "passed", "skipped"],
    );
    expect(concurrent?.observations.workload?.statements).toBeGreaterThan(0);
  });

  it("catches an invariant the concurrent workload breaks", async () => {
    const result = await run(
      scenario({
        faults: { ...scenario().faults, trials: 0 },
        rerun: false,
        invariants: [
          {
            name: "names are never empty",
            kind: "violations",
            sql: "SELECT id FROM products WHERE name = ''",
            skipUnderConcurrentWrites: false,
          },
        ],
        concurrentWrites: {
          statements: [
            { sql: "UPDATE products SET name = '' WHERE id = 1", weight: 1 },
          ],
          workers: 1,
          pauseMs: 1,
        },
      }),
    );

    const concurrent = result.trials.find((trial) => trial.id === "concurrent");
    expect(concurrent?.passed).toBe(false);
    expect(concurrent?.failures).toEqual([
      {
        check: "invariant",
        message: 'invariant "names are never empty" failed: 1 row violates it',
      },
    ]);
  });

  it("fails a concurrent trial when an application statement errors", async () => {
    const result = await run(
      scenario({
        faults: { ...scenario().faults, trials: 0 },
        rerun: false,
        concurrentWrites: {
          // The first execution creates the table; later ones fail on it.
          statements: [{ sql: "CREATE TABLE app_writes (id int)", weight: 1 }],
          workers: 1,
          pauseMs: 0,
        },
      }),
    );

    const concurrent = result.trials.find((trial) => trial.id === "concurrent");
    expect(concurrent?.passed).toBe(false);
    expect(concurrent?.observations.workload?.statements).toBeGreaterThan(0);
    expect(concurrent?.observations.workload?.failedStatements).toBeGreaterThan(
      0,
    );
    expect(concurrent?.failures).toEqual([
      {
        check: "execution",
        message: expect.stringMatching(
          /^the application workload had \d+ failed statements? while the backfill ran \(first: 42P07: relation "app_writes" already exists\)$/,
        ),
      },
    ]);
  });

  it("fails a concurrent trial whose workload never completes a statement", async () => {
    const result = await run(
      scenario({
        faults: { ...scenario().faults, trials: 0 },
        rerun: false,
        concurrentWrites: {
          statements: [{ sql: "SELECT 1 / 0", weight: 1 }],
          workers: 1,
          pauseMs: 1,
        },
      }),
    );

    const concurrent = result.trials.find((trial) => trial.id === "concurrent");
    expect(concurrent?.failures).toEqual([
      {
        check: "execution",
        message:
          "the application workload never completed a statement (22012: division by zero), so nothing ran concurrently",
      },
    ]);
  });

  it("fails trials that exceed the scenario's limits", async () => {
    const result = await run(
      scenario({
        faults: { ...scenario().faults, trials: 0 },
        rerun: false,
        backfill: backfill({ ALTER: "1" }),
        limits: {
          maxRowsPerCommit: 5,
          maxTransactionDurationMs: undefined,
          forbidBlockingLocks: true,
        },
      }),
    );

    expect(result.passed).toBe(false);
    expect(result.trials[0]?.failures).toEqual([
      {
        check: "limit",
        message:
          "3 commits wrote more than 5 rows (largest: commit 4 with 11 rows)",
      },
      {
        check: "limit",
        message:
          "took locks that block application reads or writes: ALTER TABLE",
      },
    ]);
  });

  it("notes, once, the commits maxRowsPerCommit could not check, and passes rather than guessing", async () => {
    // Each batch of 10 rows is one data-modifying CTE: PostgreSQL tags it
    // SELECT 1, with no count of the rows its UPDATE wrote. Idempotent, so
    // restarts after faults cannot change the result.
    const cteBackfill = [
      "import pg from 'pg';",
      "const client = new pg.Client({ connectionString: process.env.DATABASE_URL });",
      "await client.connect();",
      "let lastId = 0;",
      "for (;;) {",
      "  const { rows } = await client.query('WITH u AS (UPDATE products SET price = id * 125 WHERE id IN (SELECT id FROM products WHERE id > $1 ORDER BY id LIMIT 10) RETURNING id) SELECT count(*)::int AS n, max(id) AS last FROM u', [lastId]);",
      "  if (rows[0].n === 0) break;",
      "  lastId = rows[0].last;",
      "}",
      "await client.end();",
    ].join("\n");
    const result = await run(
      scenario({
        faults: { ...scenario().faults, trials: 2 },
        rerun: true,
        backfill: backfill({}, [
          execPath,
          "--input-type=module",
          "--eval",
          cteBackfill,
        ]),
        limits: {
          maxRowsPerCommit: 5,
          maxTransactionDurationMs: undefined,
          forbidBlockingLocks: false,
        },
      }),
    );

    // 30 products: three batches, then a fourth CTE that updates nothing
    // but is still a write statement, so still a write commit. One note,
    // though four trials repeat the commits.
    expect(result.notes).toEqual([
      expect.stringMatching(
        /^maxRowsPerCommit could not check any of the clean run's 4 write commits: they wrote through statements whose row counts PostgreSQL does not fully report/,
      ),
    ]);
    // The 10-row commits would break the limit of 5 if counted: no failure
    // is invented, and none is hidden behind a made-up count either.
    expect(result.passed).toBe(true);
    expect(result.trials.map((trial) => trial.id)).toEqual(
      expect.arrayContaining(["clean", "rerun"]),
    );
    expect(result.trials.length).toBe(4);
    const [clean] = result.trials;
    expect(clean?.failures).toEqual([]);
    expect(clean?.execution).toEqual(
      expect.objectContaining({
        commits: 4,
        rowsWritten: 0,
        largestCommit: 0,
        uncountedCommits: 4,
      }),
    );
  });

  it("checks maxRowsPerCommit against the lower bounds of uncounted commits and notes those it could not check", async () => {
    // Three batches of 10 products, each written so that PostgreSQL does
    // not report every row it wrote.
    const mixedBackfill = [
      "import pg from 'pg';",
      "const client = new pg.Client({ connectionString: process.env.DATABASE_URL });",
      "await client.connect();",
      // A data-modifying CTE that ends in SELECT: tagged SELECT 1.
      "await client.query('WITH u AS (UPDATE products SET price = id * 125 WHERE id BETWEEN 1 AND 10 RETURNING id) SELECT count(*) FROM u');",
      // UPDATE 10, then a DO block, whose rows are never reported: the 10
      // rows are a lower bound, and already over the limit.
      "await client.query('BEGIN');",
      "await client.query('UPDATE products SET price = id * 125 WHERE id BETWEEN 11 AND 20');",
      "await client.query('DO $$ BEGIN END $$');",
      "await client.query('COMMIT');",
      // A data-modifying CTE that ends in INSERT: tagged INSERT 0 1, the
      // final statement's row only, after its UPDATE wrote 10.
      "await client.query('WITH u AS (UPDATE products SET price = id * 125 WHERE id BETWEEN 21 AND 30 RETURNING id) INSERT INTO audit (batch, n) SELECT 3, count(*) FROM u ON CONFLICT (batch) DO UPDATE SET n = excluded.n');",
      "await client.end();",
    ].join("\n");
    const result = await run(
      scenario({
        schema: [
          {
            kind: "sql",
            sql: `${PRODUCTS} CREATE TABLE audit (batch integer PRIMARY KEY, n integer NOT NULL);`,
            source: "inline SQL",
          },
        ],
        faults: { ...scenario().faults, trials: 2 },
        rerun: false,
        backfill: backfill({}, [
          execPath,
          "--input-type=module",
          "--eval",
          mixedBackfill,
        ]),
        limits: {
          maxRowsPerCommit: 5,
          maxTransactionDurationMs: undefined,
          forbidBlockingLocks: false,
        },
      }),
    );

    // The mixed commit failed the limit, so only the two CTEs went
    // unchecked; the failing clean run stops the other trials.
    expect(result.notes).toEqual([
      // The wording is unit-tested; here only the counts matter.
      expect.stringMatching(
        /^maxRowsPerCommit could not check 2 of the clean run's 3 write commits: .* The other 1 was checked\.$/,
      ),
      "No other trials ran because the clean run already fails its checks: fix that first, then interruptions can be judged.",
    ]);
    expect(result.passed).toBe(false);
    const [clean] = result.trials;
    expect(clean?.id).toBe("clean");
    expect(clean?.failures).toEqual([
      {
        check: "limit",
        message:
          "1 commit wrote more than 5 rows (largest: commit 2 with at least 10 rows)",
      },
    ]);
    // Lower bounds, never passed off as exact: 0 + 10 + 1 reported rows.
    expect(clean?.execution).toEqual(
      expect.objectContaining({
        commits: 3,
        rowsWritten: 11,
        largestCommit: 10,
        uncountedCommits: 3,
      }),
    );
  });

  it("counts the rows CREATE TABLE ... AS, CREATE MATERIALIZED VIEW ... AS and SELECT ... INTO report", async () => {
    const createBackfill = [
      "import pg from 'pg';",
      "const client = new pg.Client({ connectionString: process.env.DATABASE_URL });",
      "await client.connect();",
      "const tags = [];",
      "for (const sql of [",
      "  'CREATE TABLE IF NOT EXISTS cheap AS SELECT * FROM products WHERE id <= 12',",
      "  'CREATE MATERIALIZED VIEW IF NOT EXISTS pricey AS SELECT id FROM products WHERE id > 23',",
      "  'DROP TABLE IF EXISTS middle',",
      "  'SELECT * INTO middle FROM products WHERE id BETWEEN 13 AND 15',",
      "]) {",
      "  const result = await client.query(sql);",
      "  tags.push(result.command + ' ' + result.rowCount);",
      "}",
      "process.stdout.write(tags.join(','));",
      "await client.end();",
    ].join("\n");
    const result = await run(
      scenario({
        faults: { ...scenario().faults, trials: 0 },
        rerun: false,
        invariants: [],
        backfill: backfill({}, [
          execPath,
          "--input-type=module",
          "--eval",
          createBackfill,
        ]),
        limits: {
          maxRowsPerCommit: 10,
          maxTransactionDurationMs: undefined,
          forbidBlockingLocks: false,
        },
      }),
    );

    const [clean] = result.trials;
    // Real PostgreSQL tags each with SELECT and the rows it inserted.
    expect(clean?.execution.attempts[0]?.result.stdout).toBe(
      "SELECT 12,SELECT 7,DROP null,SELECT 3",
    );
    // All counted, so the 12-row CREATE TABLE ... AS breaks the limit and
    // no note says a commit went unchecked.
    expect(result.notes.join("\n")).not.toContain("maxRowsPerCommit");
    expect(clean?.failures).toEqual([
      {
        check: "limit",
        message:
          "1 commit wrote more than 10 rows (largest: commit 1 with 12 rows)",
      },
    ]);
    expect(clean?.execution).toEqual(
      expect.objectContaining({
        commits: 4,
        rowsWritten: 22,
        largestCommit: 12,
        uncountedCommits: 0,
      }),
    );
  });

  it("fails a backfill whose transaction stays open longer than maxTransactionDurationMs", async () => {
    const result = await run(
      scenario({
        faults: { ...scenario().faults, trials: 0 },
        rerun: false,
        schema: [{ kind: "sql", sql: "SELECT 1", source: "inline SQL" }],
        seed: [],
        invariants: [],
        limits: {
          maxRowsPerCommit: undefined,
          maxTransactionDurationMs: 1,
          forbidBlockingLocks: false,
        },
        backfill: backfill({}, [
          execPath,
          "--input-type=module",
          "--eval",
          "import pg from 'pg'; import { setTimeout as sleep } from 'node:timers/promises'; const client = new pg.Client({ connectionString: process.env.DATABASE_URL }); await client.connect(); await client.query('CREATE TABLE t (id int)'); await client.query('BEGIN'); await client.query('INSERT INTO t VALUES (1)'); await sleep(50); await client.query('COMMIT'); await client.end();",
        ]),
      }),
    );

    expect(result.trials[0]?.passed).toBe(false);
    expect(result.trials[0]?.failures).toContainEqual({
      check: "limit",
      message: expect.stringMatching(
        /^\d+ commits? ran longer than 1ms \(longest: commit \d+, \d+ms\)$/,
      ),
    });
  });

  it("allows blocking locks unless the scenario forbids them", async () => {
    const result = await run(
      scenario({
        faults: { ...scenario().faults, trials: 0 },
        rerun: false,
        backfill: backfill({ ALTER: "1" }),
      }),
    );

    expect(result.passed).toBe(true);
    expect(result.trials[0]?.observations.blockingLocks).not.toEqual([]);
  });
});
