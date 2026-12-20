import { describe, expect, it } from "vitest";
import { displayPath } from "../../../src/reporting/report.ts";
import {
  attempt,
  DIVERGED_PRODUCTS,
  divergedTrial,
  erroredScenario,
  faultTrial,
  notReachedTrial,
  report,
  scenario,
  trial,
} from "../../support/results.ts";

describe("buildReport", () => {
  it("produces the documented JSON report, field for field", () => {
    const built = report(
      scenario({
        trials: [
          trial({
            // Nonzero, so a report that dropped the real count would show.
            execution: { uncountedCommits: 2 },
            stateSkipped:
              "this is the clean run every other trial is compared with",
            invariants: [
              {
                name: "prices are in cents",
                kind: "violations",
                status: "passed",
              },
            ],
          }),
          notReachedTrial("crash", 9),
        ],
      }),
      erroredScenario({ name: "broken", description: undefined }),
    );
    const execution = {
      outcome: "completed",
      commits: 5,
      rowsWritten: 34,
      largestCommit: 11,
      uncountedCommits: 0,
      durationMs: 150,
      attempts: [
        {
          attempt: 1,
          ended: "exit 0",
          exitCode: 0,
          signal: null,
          durationMs: 120,
          commits: 5,
          struck: false,
          stdout: "",
          stderr: "",
        },
      ],
    };
    const observations = {
      connections: 1,
      statements: 12,
      errors: [],
      schemaChanges: [],
      blockingLocks: [],
      protocolErrors: 0,
    };

    expect(JSON.parse(JSON.stringify(built))).toStrictEqual({
      schemaVersion: 1,
      tool: { name: "backfilllab", version: "1.2.3" },
      startedAt: "2026-12-15T10:00:00.000Z",
      durationMs: 2500,
      seed: 42,
      postgres: [{ image: "postgres:18.7-alpine", version: "18.7" }],
      passed: false,
      summary: {
        scenarios: 2,
        passed: 1,
        failed: 0,
        errored: 1,
        trials: 2,
        failedTrials: 0,
        notReachedTrials: 1,
      },
      scenarios: [
        {
          name: "prices",
          description: "Converts prices to cents.",
          file: "backfills/prices.scenario.ts",
          passed: true,
          durationMs: 2300,
          reproduce: "backfilllab run backfills/prices.scenario.ts --seed 42",
          comparison: {
            tables: [{ name: "public.products", columns: ["id", "price"] }],
            exclusions: [],
          },
          trials: [
            {
              id: "clean",
              kind: "clean",
              status: "passed",
              passed: true,
              failures: [],
              reproduce:
                "backfilllab run backfills/prices.scenario.ts --seed 42 --trial clean",
              execution: { ...execution, uncountedCommits: 2 },
              stateSkipped:
                "this is the clean run every other trial is compared with",
              invariants: [
                {
                  name: "prices are in cents",
                  kind: "violations",
                  status: "passed",
                },
              ],
              observations,
            },
            {
              id: "crash@9",
              kind: "fault",
              fault: { kind: "crash", commit: 9, struck: false },
              status: "not-reached",
              passed: true,
              failures: [],
              reproduce:
                "backfilllab run backfills/prices.scenario.ts --seed 42 --trial crash@9",
              execution,
              invariants: [],
              observations,
            },
          ],
          notes: [],
          hints: [],
        },
        {
          name: "broken",
          file: "backfills/prices.scenario.ts",
          passed: false,
          error: {
            code: "SCENARIO_SETUP_FAILED",
            message:
              'seed step seed.sql failed: relation "missing" does not exist',
          },
          durationMs: 2300,
          reproduce: "backfilllab run backfills/prices.scenario.ts --seed 42",
          trials: [],
          notes: [],
          hints: [],
        },
      ],
    });
  });

  it("counts failed, errored and not-reached results separately", () => {
    // Dies before reaching its commit: a failure, not "not reached".
    const failedBeforeFault = faultTrial("crash", 4, {
      fault: { kind: "crash", commit: 4, struck: false },
      passed: false,
      failures: [{ check: "execution", message: "failed (exit status 1)" }],
    });
    const built = report(
      scenario({
        trials: [
          trial(),
          divergedTrial(),
          notReachedTrial(),
          failedBeforeFault,
        ],
      }),
      erroredScenario({ name: "broken" }),
      scenario({ name: "fine" }),
    );

    expect(built.passed).toBe(false);
    expect(built.summary).toEqual({
      scenarios: 3,
      passed: 1,
      failed: 1,
      errored: 1,
      trials: 6,
      failedTrials: 2,
      notReachedTrials: 1,
    });
    expect(
      built.scenarios[0]?.trials.map((candidate) => [
        candidate.id,
        candidate.status,
      ]),
    ).toEqual([
      ["clean", "passed"],
      ["crash@3", "failed"],
      ["crash@9", "not-reached"],
      ["crash@4", "failed"],
    ]);
  });

  it("keeps the last 4,000 characters of each output stream", () => {
    const exact = "y".repeat(4000);
    const long = `${"x".repeat(5000)}END`;
    const built = report(
      scenario({
        trials: [
          trial({
            execution: {
              attempts: [
                attempt({
                  struck: true,
                  result: {
                    exitCode: null,
                    signal: "SIGKILL",
                    killed: true,
                    stdout: exact,
                    stderr: long,
                  },
                }),
                attempt({ attempt: 2, result: { exitCode: 3 } }),
              ],
            },
          }),
        ],
      }),
    );

    const [first, second] =
      built.scenarios[0]?.trials[0]?.execution.attempts ?? [];
    expect(first).toMatchObject({
      attempt: 1,
      ended: "killed",
      exitCode: null,
      signal: "SIGKILL",
      struck: true,
      stdout: exact,
      stderr: `…${"x".repeat(3997)}END`,
    });
    expect(second).toMatchObject({ ended: "exit 3", exitCode: 3 });
  });

  it("reports only the tables that differ", () => {
    const same = { table: "public.backfill_progress", status: "same" } as const;
    const built = report(
      scenario({
        trials: [
          {
            ...divergedTrial(),
            state: { matches: false, tables: [same, DIVERGED_PRODUCTS] },
          },
        ],
      }),
    );

    expect(
      built.scenarios[0]?.trials[0]?.state?.tables.map((table) => table.table),
    ).toEqual(["public.products"]);
  });

  it("quotes reproduce commands for paths a shell would split", () => {
    const built = report(
      scenario({ file: "/work/my backfills/it's.scenario.ts" }),
    );

    expect(built.scenarios[0]?.reproduce).toBe(
      "backfilllab run 'my backfills/it'\\''s.scenario.ts' --seed 42",
    );
  });
});

describe("fault triggers", () => {
  it("normalizes and shortens a very long trigger statement in reports", () => {
    const built = report(
      scenario({
        trials: [
          trial(),
          faultTrial("statement-timeout", 2, {
            fault: {
              kind: "statement-timeout",
              commit: 2,
              struck: true,
              atMs: 40,
              trigger: `UPDATE products\n  SET note = '${"x".repeat(300)}'`,
            },
          }),
        ],
      }),
    );

    const trigger = built.scenarios[0]?.trials[1]?.fault?.trigger;
    expect(trigger).toMatch(/^UPDATE products SET note = 'x+…$/);
    expect(trigger).toHaveLength(200);
  });

  it("leaves a short trigger intact", () => {
    const built = report(
      scenario({
        trials: [
          trial(),
          faultTrial("crash", 2, {
            fault: {
              kind: "crash",
              commit: 2,
              struck: true,
              atMs: 40,
              trigger: "INSERT INTO marks VALUES (2)",
            },
          }),
        ],
      }),
    );

    expect(built.scenarios[0]?.trials[1]?.fault?.trigger).toBe(
      "INSERT INTO marks VALUES (2)",
    );
  });
});

describe("displayPath", () => {
  it("shows paths inside the directory relative to it, others in full", () => {
    expect(displayPath("/work", "/work/a/b.scenario.ts")).toBe(
      "a/b.scenario.ts",
    );
    expect(displayPath("/work", "/elsewhere/b.scenario.ts")).toBe(
      "/elsewhere/b.scenario.ts",
    );
    expect(displayPath("/work", "/work")).toBe("/work");
  });
});
