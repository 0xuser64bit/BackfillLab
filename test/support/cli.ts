import { createProgram, type ProgramOptions } from "../../src/cli/program.ts";
import { runProgram } from "../../src/cli/run.ts";
import type { ExitCode } from "../../src/shared/errors.ts";
import { createLogger } from "../../src/shared/logger.ts";

export interface CliRunResult {
  readonly exitCode: ExitCode;
  readonly stdout: string;
  readonly stderr: string;
}

export type CliOptions = Partial<Omit<ProgramOptions, "output">>;

/**
 * Runs the real BackfillLab program in-process with captured output.
 * Use this for CLI behavior tests; it exercises the same parsing and error
 * mapping as the `backfilllab` binary without spawning a process.
 *
 * No PostgreSQL server is started unless the test passes `startServer`
 * (integration tests pass the test container): a unit test that reaches the
 * database fails instead of starting Docker.
 */
export async function runCli(
  argv: readonly string[],
  options: CliOptions = {},
): Promise<CliRunResult> {
  let stdout = "";
  let stderr = "";
  const output = {
    writeOut: (text: string) => {
      stdout += text;
    },
    writeErr: (text: string) => {
      stderr += text;
    },
  };

  const program = createProgram({
    version: "0.0.0-test",
    startServer: () =>
      Promise.reject(
        new Error("runCli: this test did not provide a PostgreSQL server"),
      ),
    ...options,
    output,
  });
  const logger = createLogger({ level: "debug", write: output.writeErr });
  const exitCode = await runProgram(program, argv, logger);

  return { exitCode, stdout, stderr };
}
