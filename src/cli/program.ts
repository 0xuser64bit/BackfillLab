import path from "node:path";
import { versions } from "node:process";
import { Command } from "commander";
import {
  type PostgresServer,
  startPostgresServer,
} from "../database/server.ts";
import { registerDoctorCommand } from "./commands/doctor.ts";
import { registerInitCommand } from "./commands/init.ts";
import { registerRunCommand } from "./commands/run.ts";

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
  /** Directory relative paths resolve against. Defaults to the current one. */
  readonly cwd?: string;
  readonly environment?: {
    readonly variables: Readonly<Record<string, string | undefined>>;
    readonly stepSummary: string | undefined;
  };
  /** Whether stdout shows colors. */
  readonly color?: boolean;
  /** Whether stderr is a terminal (progress updates a single line). */
  readonly interactive?: boolean;
  /** Aborted on Ctrl+C: running backfills are stopped and databases dropped. */
  readonly signal?: AbortSignal;
  /** Starts the disposable PostgreSQL server; replaced in tests. */
  readonly startServer?: (image: string) => Promise<PostgresServer>;
  readonly now?: () => Date;
  readonly nodeVersion?: string;
}

/** What commands receive: every option, with defaults applied. */
export type ProgramContext = Required<Omit<ProgramOptions, "signal">> &
  Pick<ProgramOptions, "signal">;

/**
 * Builds the BackfillLab command tree.
 *
 * The program never touches `process` directly: output goes through the
 * injected streams and `exitOverride()` turns Commander's exits into thrown
 * `CommanderError`s, which `runProgram` maps to exit codes.
 */
export function createProgram(options: ProgramOptions): Command {
  const context: ProgramContext = {
    version: options.version,
    output: options.output,
    cwd: options.cwd ?? path.resolve(),
    environment: options.environment ?? {
      variables: {},
      stepSummary: undefined,
    },
    color: options.color ?? false,
    interactive: options.interactive ?? false,
    startServer:
      options.startServer ?? ((image) => startPostgresServer({ image })),
    now: options.now ?? (() => new Date()),
    nodeVersion: options.nodeVersion ?? versions.node,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const program = new Command();

  program
    .name("backfilllab")
    .description(
      "Test PostgreSQL backfill scripts against disposable databases: interrupt them at commit boundaries, restart them, and verify the result.",
    )
    .version(options.version)
    .configureOutput({
      writeOut: options.output.writeOut,
      writeErr: options.output.writeErr,
    })
    .exitOverride()
    .showHelpAfterError()
    .action(() => {
      const [unknown] = program.args;
      if (unknown !== undefined) {
        program.error(`error: unknown command '${unknown}'`);
      }
      program.help();
    });

  // Subcommands inherit the output and exit settings above, so they must be
  // registered after them.
  registerRunCommand(program, context);
  registerInitCommand(program, context);
  registerDoctorCommand(program, context);
  // Set last, so subcommands keep rejecting excess arguments: the root
  // action reports an unknown command itself.
  program.allowExcessArguments();

  return program;
}
