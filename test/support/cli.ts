import { createProgram } from "../../src/cli/program.ts";
import { runProgram } from "../../src/cli/run.ts";
import type { ExitCode } from "../../src/shared/errors.ts";
import { createLogger } from "../../src/shared/logger.ts";

export interface CliRunResult {
  readonly exitCode: ExitCode;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs the real BackfillLab program in-process with captured output.
 * Use this for CLI behavior tests; it exercises the same parsing and error
 * mapping as the `backfilllab` binary without spawning a process.
 */
export async function runCli(
  argv: readonly string[],
  version = "0.0.0-test",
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

  const program = createProgram({ version, output });
  const logger = createLogger({ level: "debug", write: output.writeErr });
  const exitCode = await runProgram(program, argv, logger);

  return { exitCode, stdout, stderr };
}
