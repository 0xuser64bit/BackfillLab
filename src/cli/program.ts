import { Command } from "commander";

export interface ProgramOptions {
  /** Version string printed by `--version`. */
  readonly version: string;
}

/**
 * Builds the BackfillLab command tree.
 *
 * Kept free of process-level side effects (no `process.exit`, no direct
 * stdout writes) so it can be exercised in unit tests.
 */
export function createProgram(options: ProgramOptions): Command {
  const program = new Command();

  program
    .name("backfilllab")
    .description(
      "Test PostgreSQL backfill scripts against disposable databases.",
    )
    .version(options.version)
    .showHelpAfterError()
    .action(() => {
      program.help();
    });

  return program;
}
