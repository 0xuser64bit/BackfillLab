import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_POSTGRES_IMAGE } from "../../../src/database/server.ts";
import { FAULT_KINDS } from "../../../src/scenario/definition.ts";
import { validateScenario } from "../../../src/scenario/validate.ts";

const directory = mkdtempSync(path.join(tmpdir(), "bfl-validate-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
writeFileSync(path.join(directory, "schema.sql"), "CREATE TABLE t (id int);");
mkdirSync(path.join(directory, "sql"));
writeFileSync(
  path.join(directory, "sql", "seed.sql"),
  "INSERT INTO t VALUES (1);",
);
const file = path.join(directory, "accounts.scenario.ts");

/** The validation error message, or fails the test if validation passed. */
function problems(definition: unknown): string {
  try {
    validateScenario(definition, file);
  } catch (error) {
    expect(error).toMatchObject({
      name: "BackfillLabError",
      code: "SCENARIO_INVALID",
      exitCode: 2,
    });
    return (error as Error).message;
  }
  throw new Error("Expected the scenario to be rejected");
}

describe("validateScenario", () => {
  it("applies every default to a minimal scenario", () => {
    const scenario = validateScenario(
      { schema: "schema.sql", backfill: { command: "node backfill.ts" } },
      file,
    );

    expect(scenario).toEqual({
      name: "accounts",
      description: undefined,
      file,
      directory,
      schema: [
        { kind: "sql", sql: "CREATE TABLE t (id int);", source: "schema.sql" },
      ],
      seed: [],
      backfill: {
        command: ["node", "backfill.ts"],
        cwd: directory,
        env: {},
        inheritEnv: [],
        timeoutMs: 60_000,
      },
      invariants: [],
      faults: {
        trials: 8,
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
      postgres: { image: DEFAULT_POSTGRES_IMAGE },
    });
  });

  it("accepts every kind of setup step and every setting", () => {
    const scenario = validateScenario(
      {
        name: "Accounts display name",
        description: "Fill display_name",
        schema: [
          "schema.sql",
          { sql: "CREATE INDEX ON t (id)" },
          { command: ["npx", "prisma", "migrate", "deploy"], env: { CI: "1" } },
        ],
        seed: { file: "sql/seed.sql" },
        backfill: {
          command: ["node", "--max-old-space-size=256", "backfill.ts"],
          cwd: "sql",
          env: { BATCH_SIZE: "500" },
          inheritEnv: ["FEATURE_FLAGS"],
          timeoutMs: 5_000,
        },
        invariants: [
          {
            name: "all filled",
            violations: "SELECT id FROM t WHERE x IS NULL",
          },
          { name: "positive", assert: "SELECT min(id) > 0 FROM t" },
          {
            name: "count kept",
            preserved: "SELECT count(*) FROM t",
            skipUnderConcurrentWrites: true,
          },
        ],
        faults: { trials: 2, kinds: ["crash", "crash"], maxRestarts: 1 },
        rerun: false,
        concurrentWrites: {
          statements: [
            "INSERT INTO t VALUES (2)",
            { sql: "SELECT 1", weight: 3 },
          ],
          workers: 4,
          pauseMs: 0,
        },
        compare: {
          ignoreTables: ["audit_log", "ops.jobs"],
          ignoreColumns: { t: ["updated_at"] },
        },
        limits: {
          maxRowsPerCommit: 1_000,
          maxTransactionDurationMs: 5_000,
          forbidBlockingLocks: true,
        },
        postgres: { image: "postgres:17-alpine" },
      },
      file,
    );

    expect(scenario.schema.map((step) => [step.kind, step.source])).toEqual([
      ["sql", "schema.sql"],
      ["sql", "inline SQL"],
      ["command", "npx prisma migrate deploy"],
    ]);
    expect(scenario.seed).toEqual([
      {
        kind: "sql",
        sql: "INSERT INTO t VALUES (1);",
        source: path.join("sql", "seed.sql"),
      },
    ]);
    expect(scenario.backfill.cwd).toBe(path.join(directory, "sql"));
    expect(scenario.invariants.map((invariant) => invariant.kind)).toEqual([
      "violations",
      "assert",
      "preserved",
    ]);
    expect(scenario.faults).toEqual({
      trials: 2,
      kinds: ["crash"],
      maxRestarts: 1,
    });
    expect(scenario.concurrentWrites).toEqual({
      statements: [
        { sql: "INSERT INTO t VALUES (2)", weight: 1 },
        { sql: "SELECT 1", weight: 3 },
      ],
      workers: 4,
      pauseMs: 0,
    });
    expect(scenario.compare).toEqual({
      ignoreTables: ["public.audit_log", "ops.jobs"],
      ignoreColumns: { "public.t": ["updated_at"] },
    });
    expect(scenario.limits).toEqual({
      maxRowsPerCommit: 1_000,
      maxTransactionDurationMs: 5_000,
      forbidBlockingLocks: true,
    });
  });

  it("reports every problem at once, with its path", () => {
    const message = problems({
      schema: ["missing.sql", { sql: "" }, { sql: "x", file: "y" }],
      backfill: { command: [], timeoutMs: -1, cwd: "nope" },
      invariants: [
        { name: "a", violations: "SELECT 1" },
        { name: "a", assert: "SELECT true", preserved: "SELECT 1" },
      ],
      faults: { kinds: ["meteor"], trials: 1.5 },
      concurrentWrites: { statements: [] },
      limits: { maxTransactionDurationMs: 0 },
    });

    expect(message).toContain(`Invalid scenario ${file}:`);
    expect(message).toContain(
      `schema[0]: file not found: ${path.join(directory, "missing.sql")}`,
    );
    expect(message).toContain("schema[1].sql: must be a non-empty string");
    expect(message).toContain(
      'schema[2]: must have exactly one of "sql", "file" or "command"',
    );
    expect(message).toContain("backfill.command: must not be empty");
    expect(message).toContain(
      "backfill.timeoutMs: must be a whole number from 100 to 86400000",
    );
    expect(message).toContain(
      `backfill.cwd: directory not found: ${path.join(directory, "nope")}`,
    );
    expect(message).toContain(
      'invariants[1].name: duplicates another invariant\'s name "a"',
    );
    expect(message).toContain(
      'invariants[1]: must have exactly one of "violations", "assert" or "preserved"',
    );
    expect(message).toContain('faults.kinds: unknown fault kind "meteor"');
    expect(message).toContain(
      "faults.trials: must be a whole number from 0 to 1000",
    );
    expect(message).toContain(
      "concurrentWrites.statements: must be a non-empty list of SQL statements",
    );
    expect(message).toContain(
      "limits.maxTransactionDurationMs: must be a whole number from 1 to 86400000",
    );
  });

  it("requires a schema and a backfill", () => {
    const message = problems({});

    expect(message).toContain("schema: is required");
    expect(message).toContain("backfill: is required");
  });

  it("suggests the intended name for a misspelled setting", () => {
    const message = problems({
      schema: "schema.sql",
      backfill: { comand: "node b.ts" },
      invariant: [],
    });

    expect(message).toContain(
      'backfill.comand: unknown setting (did you mean "command"?)',
    );
    expect(message).toContain(
      'invariant: unknown setting (did you mean "invariants"?)',
    );
  });

  it("refuses to let a scenario redirect the backfill's database connection", () => {
    const message = problems({
      schema: "schema.sql",
      backfill: {
        command: "node b.ts",
        env: { DATABASE_URL: "postgres://prod.example.test/app", PGHOST: "x" },
        inheritEnv: ["PGPASSWORD"],
      },
      seed: { command: "node seed.ts", env: { BACKFILLLAB_TRIAL: "x" } },
    });

    expect(message).toContain(
      "backfill.env.DATABASE_URL: is set by BackfillLab",
    );
    expect(message).toContain("backfill.env.PGHOST: is set by BackfillLab");
    expect(message).toContain(
      "backfill.inheritEnv: PGPASSWORD is set by BackfillLab",
    );
    expect(message).toContain(
      "seed.env.BACKFILLLAB_TRIAL: is set by BackfillLab",
    );
  });

  it("rejects a default export that is not an object", () => {
    expect(problems(() => ({}))).toContain(
      "the default export must be a scenario object",
    );
  });

  it("reports an unterminated quote in a command line", () => {
    expect(
      problems({ schema: "schema.sql", backfill: { command: "node 'b.ts" } }),
    ).toContain("backfill.command: has an unterminated quote");
  });
});
