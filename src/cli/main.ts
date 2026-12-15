#!/usr/bin/env node
import { ExitCode } from "../shared/errors.ts";
import { createLogger } from "../shared/logger.ts";
import { readEnvironment } from "./environment.ts";
import { createProgram } from "./program.ts";
import { runProgram } from "./run.ts";
import { readPackageVersion } from "./version.ts";

// Composition root: the only module that touches process-level state.
// Setting `process.exitCode` (instead of calling `process.exit()`) lets
// pending stdout/stderr writes flush before the process ends.

const output = {
  writeOut: (text: string) => process.stdout.write(text),
  writeErr: (text: string) => process.stderr.write(text),
};
const environment = readEnvironment();

// The first Ctrl+C stops running backfills and removes every disposable
// database and container; a second one exits immediately.
const interrupt = new AbortController();
process.once("SIGINT", () => {
  output.writeErr("\nInterrupted: stopping backfills and cleaning up…\n");
  interrupt.abort();
  process.once("SIGINT", () => {
    process.exitCode = ExitCode.Interrupted;
    process.kill(process.pid, "SIGINT");
  });
});
process.once("SIGTERM", () => interrupt.abort());

const program = createProgram({
  version: readPackageVersion(),
  output,
  cwd: process.cwd(),
  environment,
  color:
    !environment.noColor &&
    (environment.forceColor || process.stdout.isTTY === true),
  interactive: process.stderr.isTTY === true,
  signal: interrupt.signal,
});
const logger = createLogger({ level: "info", write: output.writeErr });

process.exitCode = await runProgram(program, process.argv.slice(2), logger);
