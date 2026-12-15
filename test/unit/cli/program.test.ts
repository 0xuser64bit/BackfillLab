import { describe, expect, it } from "vitest";
import { ExitCode } from "../../../src/shared/errors.ts";
import { runCli } from "../../support/cli.ts";

describe("backfilllab CLI", () => {
  it.each([["--version"], ["-V"]])(
    "prints the version to stdout for %s",
    async (flag) => {
      const result = await runCli([flag], { version: "1.2.3-test" });

      expect(result).toEqual({
        exitCode: ExitCode.Success,
        stdout: "1.2.3-test\n",
        stderr: "",
      });
    },
  );

  it("prints usage, description and options for --help", async () => {
    const result = await runCli(["--help"]);

    expect(result.exitCode).toBe(ExitCode.Success);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage: backfilllab [options]");
    expect(result.stdout).toContain(
      "Test PostgreSQL backfill scripts against disposable databases",
    );
    expect(result.stdout).toContain("--version");
    expect(result.stdout).toContain("--help");
  });

  it("prints the same help when run without arguments", async () => {
    const withoutArguments = await runCli([]);
    const withHelpFlag = await runCli(["--help"]);

    expect(withoutArguments).toEqual(withHelpFlag);
  });

  it("rejects an unknown option with the usage exit code", async () => {
    const result = await runCli(["--nope"]);

    expect(result.exitCode).toBe(ExitCode.Usage);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: unknown option '--nope'");
    expect(result.stderr).toContain("Usage: backfilllab [options]");
  });

  it("rejects an unknown command with the usage exit code", async () => {
    const result = await runCli(["nope"]);

    expect(result.exitCode).toBe(ExitCode.Usage);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: unknown command 'nope'");
  });

  it("lists its commands in the help", async () => {
    const result = await runCli(["--help"]);

    expect(result.stdout).toMatch(/^ {2}run \[options\] \[scenarios\.\.\.\]/m);
    expect(result.stdout).toMatch(/^ {2}init \[directory\]/m);
    expect(result.stdout).toMatch(/^ {2}doctor \[options\]/m);
  });
});
