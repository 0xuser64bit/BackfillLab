import { readFileSync } from "node:fs";

/**
 * Reads the package version from `package.json`.
 *
 * The relative path resolves identically from `src/cli/` (development) and
 * `dist/cli/` (compiled), both of which sit two levels below the root.
 */
export function readPackageVersion(): string {
  const packageJsonUrl = new URL("../../package.json", import.meta.url);
  const parsed: unknown = JSON.parse(readFileSync(packageJsonUrl, "utf8"));

  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "version" in parsed &&
    typeof parsed.version === "string"
  ) {
    return parsed.version;
  }

  throw new Error(`No string "version" field in ${packageJsonUrl.pathname}`);
}
