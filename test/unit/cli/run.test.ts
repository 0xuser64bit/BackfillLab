import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { runProgram } from "../../../src/cli/run.ts";
import { BackfillLabError, ExitCode } from "../../../src/shared/errors.ts";
import { createLogger } from "../../../src/shared/logger.ts";

/** A one-action program, isolating `runProgram`'s error mapping. */
function programWithAction(action: () => void | Promise<void>): Command {
  return new Command()
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(action);
}

async function run(action: () => void | Promise<void>) {
  let stderr = "";
  const logger = createLogger({
    level: "debug",
    write: (line) => {
      stderr += line;
    },
  });
  const exitCode = await runProgram(programWithAction(action), [], logger);
  return { exitCode, stderr };
}

describe("runProgram", () => {
  it("returns Success and logs nothing when the action completes", async () => {
    const result = await run(async () => {});

    expect(result).toEqual({ exitCode: ExitCode.Success, stderr: "" });
  });

  it("reports a BackfillLabError by message and code, without a stack trace", async () => {
    const result = await run(() => {
      throw new BackfillLabError("Target database is not disposable.", {
        code: "DATABASE_UNSAFE_TARGET",
        exitCode: ExitCode.Usage,
      });
    });

    expect(result).toEqual({
      exitCode: ExitCode.Usage,
      stderr:
        "error: Target database is not disposable. [DATABASE_UNSAFE_TARGET]\n",
    });
  });

  it("uses the Failure exit code for a BackfillLabError without one", async () => {
    const result = await run(async () => {
      throw new BackfillLabError("Backfill failed.", { code: "TEST_FAILURE" });
    });

    expect(result.exitCode).toBe(ExitCode.Failure);
  });

  it("only sets the exit code for a failure the command already reported", async () => {
    const result = await run(() => {
      throw new BackfillLabError("2 scenarios failed.", {
        code: "RUN_FAILED",
        alreadyReported: true,
      });
    });

    expect(result).toEqual({ exitCode: ExitCode.Failure, stderr: "" });
  });

  it("reports an unexpected error as an internal bug with its stack trace", async () => {
    const result = await run(async () => {
      throw new TypeError("cannot read properties of undefined");
    });

    expect(result.exitCode).toBe(ExitCode.Failure);
    expect(result.stderr).toContain(
      "error: Unexpected internal error. This is a bug in BackfillLab.",
    );
    expect(result.stderr).toContain(
      "TypeError: cannot read properties of undefined",
    );
    expect(result.stderr).toMatch(/\n\s+at /);
  });

  it("reports a thrown non-Error value as an internal bug", async () => {
    const result = await run(() => {
      throw "boom";
    });

    expect(result.exitCode).toBe(ExitCode.Failure);
    expect(result.stderr).toContain("Non-error value thrown: boom");
  });
});
