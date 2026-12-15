import path from "node:path";
import { execPath } from "node:process";
import { fileURLToPath } from "node:url";
import { type CliOptions, type CliRunResult, runCli } from "./cli.ts";
import { testPostgresServer } from "./postgres-server.ts";

export const REPOSITORY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/**
 * Runs the CLI as a user would from `cwd` (the repository by default), on
 * the integration test container. Backfills get only a `PATH` that finds
 * this Node.js, so nothing else leaks in from the shell running the tests.
 */
export function runCliOnTestServer(
  argv: readonly string[],
  options: CliOptions = {},
): Promise<CliRunResult> {
  return runCli(argv, {
    cwd: REPOSITORY,
    environment: {
      variables: { PATH: path.dirname(execPath) },
      stepSummary: undefined,
    },
    startServer: () => Promise.resolve(testPostgresServer()),
    ...options,
  });
}
