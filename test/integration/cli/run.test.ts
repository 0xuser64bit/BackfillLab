import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { execPath } from "node:process";
import { describe, expect, it } from "vitest";
import type {
  RunReport,
  ScenarioReport,
  TrialReport,
} from "../../../src/reporting/report.ts";
import { FAULT_KINDS } from "../../../src/scenario/definition.ts";
import { ExitCode } from "../../../src/shared/errors.ts";
import type { CliRunResult } from "../../support/cli.ts";
import {
  runCliOnTestServer as cli,
  REPOSITORY,
} from "../../support/cli-integration.ts";
import { temporaryDirectory } from "../../support/temporary-directory.ts";

const EXAMPLES = path.join(REPOSITORY, "examples");

/** The JSON report on stdout, failing with stderr if there is none. */
function reportOf(result: CliRunResult): RunReport {
  expect(result.stderr).not.toContain("Unexpected internal error");
  try {
    return JSON.parse(result.stdout) as RunReport;
  } catch {
    throw new Error(`stdout is not a JSON report. stderr:\n${result.stderr}`);
  }
}

function scenarioNamed(report: RunReport, name: string): ScenarioReport {
  const found = report.scenarios.find((scenario) => scenario.name === name);
  if (found === undefined) {
    throw new Error(`no scenario named ${name}`);
  }
  return found;
}

const failed = (scenario: ScenarioReport): TrialReport[] =>
  scenario.trials.filter((trial) => trial.status === "failed");

/** Words of a reproduce command, honoring the single quotes `quote()` adds. */
function words(command: string): string[] {
  return [...command.matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map(
    ([, quoted, bare]) => quoted?.replaceAll("'\\''", "'") ?? bare ?? "",
  );
}

/** A broken fault-trial failure: the backfill finished, the result is wrong. */
function expectWrongResultAfterFault(trial: TrialReport): void {
  expect(trial.id).toMatch(new RegExp(`^(${FAULT_KINDS.join("|")})@\\d+$`));
  expect(trial.execution.outcome).toBe("completed");
  expect(trial.failures.map((failure) => failure.check)).not.toContain(
    "execution",
  );
  expect(trial.failures.length).toBeGreaterThan(0);
}

/**
 * Each example directory, with what its run must show. Those run with
 * --exhaustive try every fault at every commit, so their verdicts cannot
 * depend on which commits the seed picks; the others use seed 7's plan,
 * whose anchor commits always include the ones these bugs need.
 */
const EXAMPLE_CHECKS: Record<
  string,
  {
    readonly options: readonly string[];
    readonly check: (report: RunReport) => void;
  }
> = {
  "archive-orders": {
    // Exhaustive so every fault kind strikes at every commit: the seed puts
    // exactly 1,000 orders before the cutoff, so the broken version always
    // makes 4 batches of a copy commit and a delete commit.
    options: ["--exhaustive"],
    check(report) {
      const copyThenDelete = scenarioNamed(
        report,
        "archive-orders (copy, then delete)",
      );
      expect(copyThenDelete.passed).toBe(false);
      const failedTrials = failed(copyThenDelete);
      // A batch is left copied but not deleted after a copy commit that
      // succeeded (crash, ambiguous commit) or a delete that rolled back
      // (connection loss, statement and lock timeouts); every other trial
      // passes.
      const copies = [1, 3, 5, 7];
      const deletes = [2, 4, 6, 8];
      expect(failedTrials.map((trial) => trial.id).sort()).toEqual(
        [
          ...["crash", "ambiguous-commit"].flatMap((kind) =>
            copies.map((commit) => `${kind}@${commit}`),
          ),
          ...["connection-loss", "statement-timeout", "lock-timeout"].flatMap(
            (kind) => deletes.map((commit) => `${kind}@${commit}`),
          ),
        ].sort(),
      );
      for (const trial of failedTrials) {
        // Stuck, not silently wrong: every restart copies a batch the
        // archive already holds and stops on its primary key.
        expect(trial.execution.outcome).toBe("failed");
        expect(trial.execution.attempts.at(-1)?.stderr).toContain(
          "orders_archive_pkey",
        );
        expect(trial.failures).toEqual(
          expect.arrayContaining([
            {
              check: "execution",
              message: expect.stringMatching(
                /^the backfill still failed after \d+ restarts? \(exit status 1\)$/,
              ),
            },
            {
              check: "invariant",
              message: expect.stringContaining(
                'invariant "no order is both live and archived" failed',
              ),
            },
          ]),
        );
      }
      expect(copyThenDelete.hints.map((hint) => hint.title)).toContain(
        "It does not recover from interruptions",
      );

      const moveInOneStatement = scenarioNamed(
        report,
        "archive-orders (move in one statement)",
      );
      expect(moveInOneStatement.passed).toBe(true);
      // Passing means something only if faults struck between its batches.
      const commits =
        moveInOneStatement.trials.find((trial) => trial.kind === "clean")
          ?.execution.commits ?? 0;
      expect(commits).toBeGreaterThan(1);
      expect(
        moveInOneStatement.trials.filter((trial) => trial.status === "passed")
          .length,
      ).toBe(moveInOneStatement.trials.length);
      expect(
        moveInOneStatement.trials.filter((trial) => trial.kind === "fault"),
      ).toHaveLength(FAULT_KINDS.length * commits);
    },
  },
  "email-normalize": {
    options: [],
    check(report) {
      const offset = scenarioNamed(
        report,
        "email-normalize (OFFSET pagination)",
      );
      expect(offset.passed).toBe(false);
      // Wrong even without interruptions: only the clean run ran, and it
      // finished but skipped rows.
      expect(offset.trials.map((trial) => trial.id)).toEqual(["clean"]);
      expect(offset.trials[0]?.execution.outcome).toBe("completed");
      expect(offset.trials[0]?.failures).toEqual([
        {
          check: "invariant",
          message: expect.stringContaining(
            'invariant "every email is normalized" failed',
          ),
        },
      ]);
      expect(
        scenarioNamed(report, "email-normalize (keyset pagination)").passed,
      ).toBe(true);
    },
  },
  "prices-to-cents": {
    options: ["--exhaustive"],
    check(report) {
      const inPlace = scenarioNamed(
        report,
        "prices-to-cents (in place, separate checkpoint)",
      );
      expect(inPlace.passed).toBe(false);
      expect(failed(inPlace).length).toBeGreaterThan(0);
      for (const trial of failed(inPlace)) {
        expectWrongResultAfterFault(trial);
      }
      expect(inPlace.hints.map((hint) => hint.title)).toContain(
        "Work is applied twice after a restart",
      );

      const newColumn = scenarioNamed(
        report,
        "prices-to-cents (new column, idempotent)",
      );
      expect(newColumn.passed).toBe(true);
      // Each batch is a data-modifying CTE tagged SELECT 1: its
      // maxRowsPerCommit cannot be checked, and the report says so.
      expect(newColumn.notes).toEqual([
        expect.stringMatching(
          /^maxRowsPerCommit could not check any of the clean run's \d+ write commits: they wrote through statements whose row counts PostgreSQL does not fully report \(data-modifying CTEs/,
        ),
      ]);
      // --exhaustive: every kind of fault at every commit of the clean run.
      const commits =
        newColumn.trials.find((trial) => trial.kind === "clean")?.execution
          .commits ?? 0;
      expect(commits).toBeGreaterThan(1);
      expect(
        new Set(
          newColumn.trials
            .filter((trial) => trial.kind === "fault")
            .map((trial) => trial.id),
        ),
      ).toEqual(
        new Set(
          FAULT_KINDS.flatMap((kind) =>
            Array.from(
              { length: commits },
              (_, index) => `${kind}@${index + 1}`,
            ),
          ),
        ),
      );
    },
  },
  "silent-skip": {
    options: [],
    check(report) {
      const swallowed = scenarioNamed(
        report,
        "silent-skip (swallowed batch errors)",
      );
      expect(swallowed.passed).toBe(false);
      expect(swallowed.trials.map((trial) => trial.id)[0]).toBe("clean");
      const failedTrials = failed(swallowed);
      expect(failedTrials.length).toBeGreaterThan(0);
      for (const trial of failedTrials) {
        expectWrongResultAfterFault(trial);
        expect(trial.fault?.kind).toMatch(/^(statement|lock)-timeout$/);
        expect(trial.failures.map((failure) => failure.message)).toEqual(
          expect.arrayContaining([
            expect.stringContaining(
              'invariant "every invoice has its cents" failed',
            ),
          ]),
        );
      }
      expect(new Set(failedTrials.map((trial) => trial.fault?.kind))).toEqual(
        new Set(["statement-timeout", "lock-timeout"]),
      );
      expect(swallowed.hints.map((hint) => hint.title)).toContain(
        "A failed statement was ignored",
      );
      expect(
        scenarioNamed(report, "silent-skip (propagated errors)").passed,
      ).toBe(true);
    },
  },
  "titles-to-slugs": {
    options: [],
    check(report) {
      const lockThenUpdate = scenarioNamed(
        report,
        "titles-to-slugs (lock, then one UPDATE)",
      );
      expect(lockThenUpdate.passed).toBe(false);
      // The data comes out right: every invariant holds, so the only
      // failures are the limits, and because the clean run already fails
      // its checks, no other trial runs.
      expect(lockThenUpdate.trials.map((trial) => trial.id)).toEqual(["clean"]);
      const [clean] = lockThenUpdate.trials;
      expect(clean?.execution.outcome).toBe("completed");
      expect(clean?.failures).toEqual([
        {
          check: "limit",
          message: expect.stringContaining("commit 1 with 2500 rows"),
        },
        {
          check: "limit",
          message: expect.stringContaining("LOCK TABLE"),
        },
      ]);
      expect(lockThenUpdate.notes.join("\n")).toContain(
        "No other trials ran because the clean run already fails its checks",
      );
      expect(lockThenUpdate.hints.map((hint) => hint.title).sort()).toEqual(
        ["Batches are too large", "It blocks the application"].sort(),
      );

      const batchedUpdates = scenarioNamed(
        report,
        "titles-to-slugs (batched updates)",
      );
      expect(batchedUpdates.passed).toBe(true);
      // 2,500 articles in batches of 250: ten short commits of 250 rows
      // each, within the same limits the locked version breaks. (The
      // session SET and the final empty SELECT are not commits.)
      const cleanBatched = batchedUpdates.trials.find(
        (trial) => trial.kind === "clean",
      );
      expect(cleanBatched?.execution.commits).toBe(10);
      expect(cleanBatched?.execution.largestCommit).toBe(250);
      // Plain UPDATEs report their rows: every commit was checked.
      expect(cleanBatched?.execution.uncountedCommits).toBe(0);
      expect(batchedUpdates.notes.join("\n")).not.toContain("maxRowsPerCommit");
      // No blocking lock was taken, whatever the limits say: observed
      // directly.
      expect(cleanBatched?.observations.blockingLocks).toEqual([]);
      // Faults did strike between its batches, and it survived them.
      const faultTrials = batchedUpdates.trials.filter(
        (trial) => trial.kind === "fault",
      );
      expect(faultTrials.length).toBeGreaterThan(0);
      for (const trial of faultTrials) {
        expect(trial.fault?.struck).toBe(true);
      }
      expect(faultTrials.some((trial) => (trial.fault?.commit ?? 0) > 1)).toBe(
        true,
      );
      expect(
        batchedUpdates.trials.filter((trial) => trial.status === "passed")
          .length,
      ).toBe(batchedUpdates.trials.length);
    },
  },
  "wallet-cents": {
    options: [],
    check(report) {
      const readModifyWrite = scenarioNamed(
        report,
        "wallet-cents (read, convert, write back)",
      );
      // Survives every interruption; loses updates only under concurrent writes.
      expect(failed(readModifyWrite).map((trial) => trial.id)).toEqual([
        "concurrent",
      ]);
      const [concurrent] = failed(readModifyWrite);
      expect(concurrent?.execution.outcome).toBe("completed");
      expect(concurrent?.observations.workload?.statements).toBeGreaterThan(0);
      expect(concurrent?.failures).toEqual([
        {
          check: "invariant",
          message: expect.stringContaining(
            'invariant "cents always match the balance" failed',
          ),
        },
      ]);
      expect(
        scenarioNamed(report, "wallet-cents (converted in the UPDATE)").passed,
      ).toBe(true);
    },
  },
  "welcome-credits": {
    // Exhaustive so every fault kind lands between the two transactions at
    // least once, whatever the plan samples.
    options: ["--exhaustive"],
    check(report) {
      const flagAfterInsert = scenarioNamed(
        report,
        "welcome-credits (flag after insert)",
      );
      expect(flagAfterInsert.passed).toBe(false);
      for (const trial of failed(flagAfterInsert)) {
        expectWrongResultAfterFault(trial);
        expect(trial.failures.map((failure) => failure.message)).toEqual(
          expect.arrayContaining([
            expect.stringContaining(
              'invariant "every user has exactly one welcome credit" failed',
            ),
          ]),
        );
      }
      // Each kind of fault can strike between the two transactions.
      expect(
        new Set(failed(flagAfterInsert).map((trial) => trial.fault?.kind)),
      ).toEqual(new Set(FAULT_KINDS));
      expect(
        scenarioNamed(report, "welcome-credits (one transaction)").passed,
      ).toBe(true);
    },
  },
};

// Each test runs two scenarios with dozens of trials: allow for a busy
// machine running the other integration files at the same time.
describe("backfilllab run on the examples (end to end)", {
  timeout: 120_000,
}, () => {
  it("covers every example directory", async () => {
    const directories = (await readdir(EXAMPLES, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);

    expect(directories.sort()).toEqual(Object.keys(EXAMPLE_CHECKS).sort());
  });

  it.each(Object.entries(EXAMPLE_CHECKS))(
    "%s: the broken version fails for its documented reason, the fixed one passes",
    async (directory, { options, check }) => {
      const result = await cli([
        "run",
        `examples/${directory}`,
        "--seed",
        "7",
        "--parallel",
        "2",
        "--json",
        "-",
        ...options,
      ]);
      const report = reportOf(result);

      expect(result.exitCode).toBe(ExitCode.Failure);
      expect(report.summary).toMatchObject({
        scenarios: 2,
        passed: 1,
        failed: 1,
        errored: 0,
      });
      check(report);
      // With the JSON on stdout, the terminal report moves to stderr.
      expect(result.stderr).toContain("FAILED  1 of 2 scenarios failed");
    },
  );
});

describe("backfilllab run reports (end to end)", () => {
  it("stops after the first failing scenario when --bail is set", async () => {
    const result = await cli([
      "run",
      "examples/email-normalize/offset-pages.scenario.ts",
      "examples/email-normalize/keyset.scenario.ts",
      "--seed",
      "7",
      "--trials",
      "0",
      "--bail",
      "--json",
      "-",
    ]);
    const report = reportOf(result);

    expect(result.exitCode).toBe(ExitCode.Failure);
    expect(report.scenarios.map((scenario) => scenario.name)).toEqual([
      "email-normalize (OFFSET pagination)",
    ]);
  });

  it("writes every format relative to its directory, appends the job summary, and replays a failure", async () => {
    const cwd = await temporaryDirectory();
    const summary = path.join(cwd, "summary.md");
    await writeFile(summary, "# Earlier step\n");

    const result = await cli(
      [
        "run",
        path.join(EXAMPLES, "prices-to-cents/in-place.scenario.ts"),
        "--seed",
        "7",
        "--json",
        "out/report.json",
        "--html",
        "out/report.html",
        "--junit",
        "out/report.xml",
        "--markdown",
        "out/report.md",
      ],
      {
        cwd,
        environment: {
          variables: { PATH: path.dirname(execPath) },
          stepSummary: summary,
        },
      },
    );

    expect(result.exitCode).toBe(ExitCode.Failure);
    expect(result.stdout).toContain(
      "✗ FAIL  prices-to-cents (in place, separate checkpoint)",
    );
    expect(result.stderr).not.toContain("error:");
    for (const name of [
      "report.json",
      "report.html",
      "report.xml",
      "report.md",
    ]) {
      expect(result.stderr).toContain(`Wrote out/${name}\n`);
    }
    const out = (name: string) => readFile(path.join(cwd, "out", name), "utf8");
    const report = JSON.parse(await out("report.json")) as RunReport;
    expect(report.summary).toMatchObject({ scenarios: 1, failed: 1 });
    expect(await out("report.html")).toContain("Unsafe under interruption");
    expect(await out("report.xml")).toContain('<testsuites name="BackfillLab"');
    const markdown = await out("report.md");
    expect(markdown).toContain("## ❌ BackfillLab: unsafe under interruption");
    expect(await readFile(summary, "utf8")).toBe(`# Earlier step\n${markdown}`);

    // The reproduce command of a failure replays exactly that trial.
    const first = report.scenarios[0]?.trials.find(
      (trial) => trial.status === "failed",
    );
    if (first === undefined) {
      throw new Error("expected a failing trial");
    }
    const [command, ...argv] = words(first.reproduce);
    expect(command).toBe("backfilllab");
    const replay = await cli([...argv, "--json", "-"], { cwd });
    const replayed = reportOf(replay).scenarios[0];

    expect(replay.exitCode).toBe(ExitCode.Failure);
    expect(replayed?.trials.map((trial) => [trial.id, trial.status])).toEqual([
      ["clean", "passed"],
      [first.id, "failed"],
    ]);
    expect(replayed?.trials[1]?.failures).toEqual(first.failures);
  });

  it("passes with only the clean run, and prints the seed it chose", async () => {
    const result = await cli([
      "run",
      "examples/prices-to-cents/new-column.scenario.ts",
      "--trials",
      "0",
      "--json",
      "-",
    ]);
    const report = reportOf(result);

    expect(result.exitCode).toBe(ExitCode.Success);
    expect(report.scenarios[0]?.trials.map((trial) => trial.id)).toEqual([
      "clean",
      "rerun",
    ]);
    expect(report.seed).toEqual(expect.any(Number));
    expect(report.scenarios[0]?.reproduce).toContain(`--seed ${report.seed}`);
    expect(result.stderr).toContain(`seed ${report.seed}`);
  });

  it("writes the reports it can and names the ones it cannot", async () => {
    const cwd = await temporaryDirectory();
    await mkdir(path.join(cwd, "taken"));

    const result = await cli(
      [
        "run",
        path.join(EXAMPLES, "prices-to-cents/new-column.scenario.ts"),
        "--trial",
        "clean",
        "--json",
        "taken",
        "--markdown",
        "summary.md",
      ],
      { cwd },
    );

    expect(result.exitCode).toBe(ExitCode.Failure);
    expect(result.stdout).toContain(
      "✓ PASS  prices-to-cents (new column, idempotent)",
    );
    expect(result.stderr).toMatch(
      /error: Could not write the JSON report to taken \(EISDIR[^)]*\)\. \[RUN_REPORT_FAILED\]\n$/,
    );
    expect(existsSync(path.join(cwd, "summary.md"))).toBe(true);
  });
});
