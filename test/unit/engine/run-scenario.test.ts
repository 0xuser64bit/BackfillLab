import { describe, expect, it } from "vitest";
import type { BackfillExecution } from "../../../src/engine/execute.ts";
import {
  checkLimits,
  describeOutcome,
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

function commitsWith(durations: readonly number[]) {
  const base = execution("completed", [{ exitCode: 0 }]);
  return {
    ...base,
    commits: durations.map((durationMs, index) => ({
      index: index + 1,
      attempt: 1,
      atMs: 0,
      explicit: false,
      writeStatements: 1,
      rowsWritten: 1,
      durationMs,
      trigger: "UPDATE t SET a = 1",
      firstWrite: "UPDATE t SET a = 1",
    })),
  };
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
