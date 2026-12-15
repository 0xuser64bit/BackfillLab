import { existsSync } from "node:fs";
import { glob } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BackfillLabError, ExitCode } from "../shared/errors.ts";
import type { Scenario } from "./scenario.ts";
import { validateScenario } from "./validate.ts";

/** File names `backfilllab run` picks up when no scenario is named. */
export const SCENARIO_FILE_PATTERN = "**/*.scenario.{ts,mts,js,mjs}";

const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", "dist", "build"]);

/**
 * Imports a scenario file (TypeScript runs through Node.js type stripping)
 * and validates its default export.
 */
export async function loadScenario(
  file: string,
  cwd: string,
): Promise<Scenario> {
  const absolute = path.resolve(cwd, file);
  if (!existsSync(absolute)) {
    throw new BackfillLabError(`Scenario file not found: ${absolute}`, {
      code: "SCENARIO_NOT_FOUND",
      exitCode: ExitCode.Usage,
    });
  }

  let module: unknown;
  try {
    module = await import(pathToFileURL(absolute).href);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new BackfillLabError(
      `Could not load scenario ${absolute}: ${reason}`,
      { code: "SCENARIO_LOAD_FAILED", exitCode: ExitCode.Usage, cause: error },
    );
  }

  const definition =
    typeof module === "object" && module !== null && "default" in module
      ? module.default
      : undefined;
  if (definition === undefined) {
    throw new BackfillLabError(
      `Scenario ${absolute} has no default export. Export one with \`export default defineScenario({...})\`.`,
      { code: "SCENARIO_INVALID", exitCode: ExitCode.Usage },
    );
  }
  return validateScenario(definition, absolute);
}

/**
 * Finds scenario files under `cwd`, skipping dependency and build
 * directories. Paths are relative to `cwd` and sorted.
 */
export async function discoverScenarioFiles(cwd: string): Promise<string[]> {
  const files: string[] = [];
  for await (const file of glob(SCENARIO_FILE_PATTERN, {
    cwd,
    exclude: (candidate) => SKIPPED_DIRECTORIES.has(path.basename(candidate)),
  })) {
    files.push(file);
  }
  return files.sort();
}
