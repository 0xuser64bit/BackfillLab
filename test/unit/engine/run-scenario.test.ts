import { describe, expect, it } from "vitest";
import type { BackfillExecution } from "../../../src/engine/execute.ts";
import { describeOutcome } from "../../../src/engine/run-scenario.ts";
import type { CommandResult } from "../../../src/runner/process.ts";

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
