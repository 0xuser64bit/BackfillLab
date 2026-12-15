import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { ExitCode } from "../../../src/shared/errors.ts";

const execFileAsync = promisify(execFile);
const entrypoint = fileURLToPath(
  new URL("../../../src/cli/main.ts", import.meta.url),
);

/** Runs the real entry point in a child Node.js process. */
function runEntrypoint(args: readonly string[]) {
  return execFileAsync(process.execPath, [entrypoint, ...args]);
}

// Each test starts Node.js processes, which can take seconds on a busy
// machine or CI runner: well above Vitest's 5 s default for unit tests.
describe("CLI entry point (child process)", { timeout: 30_000 }, () => {
  it("prints the version declared in package.json", async () => {
    const packageJson = JSON.parse(
      await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
    ) as { version: string };

    const { stdout, stderr } = await runEntrypoint(["--version"]);

    expect(stdout).toBe(`${packageJson.version}\n`);
    expect(stderr).toBe("");
  });

  it("sets the process exit code to Usage for an unknown option", async () => {
    await expect(runEntrypoint(["--nope"])).rejects.toMatchObject({
      code: ExitCode.Usage,
      stdout: "",
      stderr: expect.stringContaining("error: unknown option '--nope'"),
    });
  });
});
