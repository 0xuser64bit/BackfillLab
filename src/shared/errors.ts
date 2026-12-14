/**
 * Process exit codes returned by the CLI.
 *
 * - `Success`: the command completed.
 * - `Failure`: the command failed (expected failure or internal bug).
 * - `Usage`: the command line was invalid (unknown option, bad argument).
 */
export const ExitCode = {
  Success: 0,
  Failure: 1,
  Usage: 2,
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

export interface BackfillLabErrorOptions {
  /**
   * Stable, machine-readable identifier in SCREAMING_SNAKE_CASE, prefixed by
   * the owning module (for example `DATABASE_UNSAFE_TARGET`). Codes are part
   * of the public contract: do not rename them casually.
   */
  readonly code: string;
  /** Exit code the CLI should use. Defaults to `ExitCode.Failure`. */
  readonly exitCode?: ExitCode;
  /** Underlying error, preserved for debugging. */
  readonly cause?: unknown;
}

/**
 * An expected, user-facing failure.
 *
 * Throw this (or a subclass) when the message is written for the person
 * running BackfillLab and no stack trace is needed. Any other thrown value is
 * treated as an internal bug and reported with its stack trace.
 */
export class BackfillLabError extends Error {
  override readonly name: string = "BackfillLabError";
  readonly code: string;
  readonly exitCode: ExitCode;

  constructor(message: string, options: BackfillLabErrorOptions) {
    super(message, { cause: options.cause });
    this.code = options.code;
    this.exitCode = options.exitCode ?? ExitCode.Failure;
  }
}

/** Renders any thrown value as text, preferring the stack trace when present. */
export function describeUnknownError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? `${error.name}: ${error.message}`;
  }
  return `Non-error value thrown: ${String(error)}`;
}
