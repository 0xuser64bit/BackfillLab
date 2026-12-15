import { type Command, CommanderError } from "commander";
import {
  BackfillLabError,
  describeUnknownError,
  ExitCode,
} from "../shared/errors.ts";
import type { Logger } from "../shared/logger.ts";

/**
 * Parses `argv` (user arguments only, without the node/script prefix) and
 * runs the matching command, translating every outcome into an exit code.
 *
 * This is the single place where errors become exit codes:
 * - `CommanderError` (help, version, invalid usage): Commander has already
 *   written its own output, so only the exit code is derived here.
 * - `BackfillLabError`: expected failure; its message is logged without a
 *   stack trace (unless the command already reported it) and its
 *   `exitCode` is returned.
 * - anything else: an internal bug; logged with its stack trace.
 *
 * The program must be created with `exitOverride()` (see `createProgram`).
 */
export async function runProgram(
  program: Command,
  argv: readonly string[],
  logger: Logger,
): Promise<ExitCode> {
  try {
    await program.parseAsync(argv, { from: "user" });
    return ExitCode.Success;
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode === 0 ? ExitCode.Success : ExitCode.Usage;
    }
    if (error instanceof BackfillLabError) {
      if (!error.alreadyReported) {
        logger.error(`${error.message} [${error.code}]`);
      }
      return error.exitCode;
    }
    logger.error(
      `Unexpected internal error. This is a bug in BackfillLab.\n${describeUnknownError(error)}`,
    );
    return ExitCode.Failure;
  }
}
