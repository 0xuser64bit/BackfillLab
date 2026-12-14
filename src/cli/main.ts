#!/usr/bin/env node
import { createLogger } from "../shared/logger.ts";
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

const program = createProgram({ version: readPackageVersion(), output });
const logger = createLogger({ level: "info", write: output.writeErr });

process.exitCode = await runProgram(program, process.argv.slice(2), logger);
