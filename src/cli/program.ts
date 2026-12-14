import { Command } from "commander";

export interface CliOutput {
  /** Command results (help text, version, reports). */
  readonly writeOut: (text: string) => void;
  /** Diagnostics and errors. */
  readonly writeErr: (text: string) => void;
}

export interface ProgramOptions {
  /** Version string printed by `--version`. */
  readonly version: string;
  readonly output: CliOutput;
}

/**
 * Builds the BackfillLab command tree.
 *
 * The program never touches `process` directly: output goes through the
 * injected streams and `exitOverride()` turns Commander's exits into thrown
 * `CommanderError`s, which `runProgram` maps to exit codes.
 */
export function createProgram(options: ProgramOptions): Command {
  const program = new Command();

  program
    .name("backfilllab")
    .description(
      "Test PostgreSQL backfill scripts against disposable databases.",
    )
    .version(options.version)
    .configureOutput({
      writeOut: options.output.writeOut,
      writeErr: options.output.writeErr,
    })
    .exitOverride()
    .showHelpAfterError()
    .action(() => {
      program.help();
    });

  return program;
}
