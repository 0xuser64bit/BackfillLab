import { describe, expect, it } from "vitest";
import type { BackfillExecution } from "../../../src/engine/execute.ts";
import {
  checkLimits,
  describeOutcome,
  summarizeCommits,
  uncountedCommitsNote,
} from "../../../src/engine/run-scenario.ts";
import type { CommandResult } from "../../../src/runner/process.ts";
import type { Scenario } from "../../../src/scenario/scenario.ts";

function execution(
  outcome: BackfillExecution["outcome"],
  results: Partial<CommandResult>[],
): BackfillExecution {
  return {
    outcome,
    attempts: results.map((result, index) => ({
      attempt: index + 1,
      commits: 0,
      struck: false,
      result: {
        exitCode: 1,
        signal: null,
        timedOut: false,
        killed: false,
        durationMs: 1,
        stdout: "",
        stderr: "",
        ...result,
      },
    })),
    commits: [],
    strike: undefined,
    statistics: {
      connections: 0,
      statements: 0,
      errors: [],
      schemaChanges: [],
      blockingLocks: [],
      protocolErrors: 0,
      internalError: undefined,
    },
    durationMs: 1,
  };
}

describe("describeOutcome", () => {
  it.each<[string, BackfillExecution]>([
    ["completed", execution("completed", [{ exitCode: 0 }])],
    ["failed (exit status 3)", execution("failed", [{ exitCode: 3 }])],
    [
      "still failed after 1 restart (exit status 1)",
      execution("failed", [
        { exitCode: null, signal: "SIGKILL" },
        { exitCode: 1 },
      ]),
    ],
    [
      "still failed after 2 restarts (signal SIGSEGV)",
      execution("failed", [{}, {}, { exitCode: null, signal: "SIGSEGV" }]),
    ],
    ["timed out after 60s", execution("timed-out", [{ timedOut: true }])],
    [
      "timed out after 60s on attempt 2",
      execution("timed-out", [{}, { timedOut: true }]),
    ],
    [
      "could not be started: spawn nope ENOENT",
      execution("not-started", [{ spawnError: "spawn nope ENOENT" }]),
    ],
    ["was interrupted", execution("interrupted", [{ exitCode: null }])],
  ])("describes %s", (message, input) => {
    expect(describeOutcome(input, 60_000)).toBe(message);
  });

  it("shows sub-second timeouts in milliseconds", () => {
    expect(
      describeOutcome(execution("timed-out", [{ timedOut: true }]), 1500),
    ).toBe("timed out after 1500ms");
  });
});

function limits(
  overrides: Partial<Scenario["limits"]> = {},
): Scenario["limits"] {
  return {
    maxRowsPerCommit: undefined,
    maxTransactionDurationMs: undefined,
    forbidBlockingLocks: false,
    ...overrides,
  };
}

/** Rows of one commit: exact, or a lower bound for an uncounted commit. */
type Rows = number | { readonly atLeast: number };

function commitsWith(
  durations: readonly number[],
  rows: readonly Rows[] = durations.map(() => 1),
) {
  const base = execution("completed", [{ exitCode: 0 }]);
  return {
    ...base,
    commits: durations.map((durationMs, index) => {
      const written = rows[index] ?? 1;
      return {
        index: index + 1,
        attempt: 1,
        atMs: 0,
        explicit: false,
        writeStatements: 1,
        rowsWritten: typeof written === "number" ? written : written.atLeast,
        rowCountKnown: typeof written === "number",
        durationMs,
        trigger: "UPDATE t SET a = 1",
        firstWrite: "UPDATE t SET a = 1",
      };
    }),
  };
}

/** Commits with these row counts; `{ atLeast }` marks an uncounted commit. */
function commitsWritingRows(rows: readonly Rows[]) {
  return commitsWith(
    rows.map(() => 1),
    rows,
  );
}

describe("checkLimits", () => {
  it("fails commits that ran longer than maxTransactionDurationMs", () => {
    expect(
      checkLimits(
        { limits: limits({ maxTransactionDurationMs: 100 }) },
        commitsWith([10, 120, 80]),
      ),
    ).toEqual([
      {
        check: "limit",
        message: "1 commit ran longer than 100ms (longest: commit 2, 120ms)",
      },
    ]);
  });

  it("reports the longest commit and formats longer limits in seconds", () => {
    expect(
      checkLimits(
        { limits: limits({ maxTransactionDurationMs: 1_000 }) },
        commitsWith([1_500, 200, 2_000]),
      ),
    ).toEqual([
      {
        check: "limit",
        message: "2 commits ran longer than 1.0s (longest: commit 3, 2.0s)",
      },
    ]);
  });

  it("stays quiet when every transaction is within the limit", () => {
    expect(
      checkLimits(
        { limits: limits({ maxTransactionDurationMs: 100 }) },
        commitsWith([100, 50]),
      ),
    ).toEqual([]);
  });
});

describe("checkLimits with uncounted commits", () => {
  it("checks maxRowsPerCommit against counted commits and the lower bounds of uncounted ones", () => {
    expect(
      checkLimits(
        { limits: limits({ maxRowsPerCommit: 100 }) },
        commitsWritingRows([50, { atLeast: 80 }, 300, { atLeast: 20 }]),
      ),
    ).toEqual([
      {
        check: "limit",
        message:
          "1 commit wrote more than 100 rows (largest: commit 3 with 300 rows)",
      },
    ]);
  });

  it("fails a commit whose lower bound alone is over the limit, saying it is a lower bound", () => {
    expect(
      checkLimits(
        { limits: limits({ maxRowsPerCommit: 1_000 }) },
        commitsWritingRows([10, { atLeast: 50_000 }, 2_000]),
      ),
    ).toEqual([
      {
        check: "limit",
        message:
          "2 commits wrote more than 1000 rows (largest: commit 2 with at least 50000 rows)",
      },
    ]);
  });
});

describe("uncountedCommitsNote", () => {
  const reason =
    "wrote through statements whose row counts PostgreSQL does not fully report (data-modifying CTEs, TRUNCATE, CLUSTER, CALL, DO or REFRESH MATERIALIZED VIEW), and the rows reported for";

  function note(rows: readonly Rows[], maxRowsPerCommit = 1_000) {
    return uncountedCommitsNote(
      { limits: limits({ maxRowsPerCommit }) },
      commitsWritingRows(rows).commits,
    );
  }

  it("says how many of the clean run's commits maxRowsPerCommit could not check, and why", () => {
    expect(
      note([{ atLeast: 3 }, 20, { atLeast: 1 }, { atLeast: 400 }, 5]),
    ).toBe(
      `maxRowsPerCommit could not check 3 of the clean run's 5 write commits: they ${reason} them stay within the limit. The other 2 were checked.`,
    );
  });

  it.each<[string, Rows[], string, string]>([
    [
      "one of several commits",
      [3, { atLeast: 4 }, 7],
      "maxRowsPerCommit could not check 1 of the clean run's 3 write commits: it ",
      " it stay within the limit. The other 2 were checked.",
    ],
    [
      "all but one commit",
      [{ atLeast: 4 }, { atLeast: 4 }, 7],
      "maxRowsPerCommit could not check 2 of the clean run's 3 write commits: they ",
      " them stay within the limit. The other 1 was checked.",
    ],
    [
      "every commit",
      [{ atLeast: 4 }, { atLeast: 4 }],
      "maxRowsPerCommit could not check any of the clean run's 2 write commits: they ",
      " them stay within the limit.",
    ],
    [
      "the only commit",
      [{ atLeast: 4 }],
      "maxRowsPerCommit could not check the clean run's only write commit: it ",
      " it stay within the limit.",
    ],
  ])("words %s", (_name, rows, opening, ending) => {
    expect(note(rows)).toBe(`${opening}${reason}${ending}`);
  });

  it("counts an uncounted commit whose lower bound breaks the limit as checked", () => {
    expect(note([50, { atLeast: 5_000 }, { atLeast: 10 }], 100)).toBe(
      `maxRowsPerCommit could not check 1 of the clean run's 3 write commits: it ${reason} it stay within the limit. The other 2 were checked.`,
    );
  });

  it.each<[string, Scenario["limits"], Rows[]]>([
    ["maxRowsPerCommit is not set", limits(), [{ atLeast: 4 }]],
    ["every commit was counted", limits({ maxRowsPerCommit: 1_000 }), [1, 2]],
    [
      "every uncounted commit already breaks the limit",
      limits({ maxRowsPerCommit: 100 }),
      [1, { atLeast: 101 }],
    ],
  ])("is undefined when %s", (_name, scenarioLimits, rows) => {
    expect(
      uncountedCommitsNote(
        { limits: scenarioLimits },
        commitsWritingRows(rows).commits,
      ),
    ).toBeUndefined();
  });
});

describe("summarizeCommits", () => {
  it("adds the lower bounds of uncounted commits into the totals and counts those commits", () => {
    expect(
      summarizeCommits(
        commitsWritingRows([40, { atLeast: 7 }, 250, { atLeast: 900 }]).commits,
      ),
    ).toEqual({
      commits: 4,
      rowsWritten: 1_197,
      largestCommit: 900,
      uncountedCommits: 2,
    });
  });

  it("gives exact totals when every commit was counted", () => {
    expect(summarizeCommits(commitsWritingRows([40, 250]).commits)).toEqual({
      commits: 2,
      rowsWritten: 290,
      largestCommit: 250,
      uncountedCommits: 0,
    });
  });
});
