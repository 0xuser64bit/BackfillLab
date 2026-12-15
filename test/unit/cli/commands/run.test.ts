import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_POSTGRES_IMAGE } from "../../../../src/database/server.ts";
import { BackfillLabError, ExitCode } from "../../../../src/shared/errors.ts";
import { runCli } from "../../../support/cli.ts";
import { temporaryDirectory } from "../../../support/temporary-directory.ts";

/** A valid scenario file that needs nothing else on disk. */
function scenarioFile(name: string): string {
  return `export default {
  name: ${JSON.stringify(name)},
  schema: { sql: "CREATE TABLE t (id integer PRIMARY KEY)" },
  backfill: { command: "node backfill.mjs" },
};
`;
}

/** A directory with one scenario, and a server stub that records its images. */
async function oneScenario() {
  const cwd = await temporaryDirectory();
  await writeFile(path.join(cwd, "a.scenario.mjs"), scenarioFile("a"));
  const images: string[] = [];
  const startServer = (image: string) => {
    images.push(image);
    return Promise.reject(
      new BackfillLabError("Could not start a disposable PostgreSQL server.", {
        code: "DATABASE_START_FAILED",
      }),
    );
  };
  return { cwd, images, startServer };
}

describe("backfilllab run", () => {
  it.each([
    [["--seed", "abc"], "seed must be a whole number from 0 to 4294967295."],
    [
      ["--seed", "4294967296"],
      "seed must be a whole number from 0 to 4294967295.",
    ],
    [["--trials", "-1"], "trials must be a whole number from 0 to 1000."],
    [["--trials", "1001"], "trials must be a whole number from 0 to 1000."],
    [["--trials", "1.5"], "trials must be a whole number from 0 to 1000."],
    [["--parallel", "0"], "parallel must be a whole number from 1 to 32."],
    [["--parallel", "33"], "parallel must be a whole number from 1 to 32."],
    [["--parallel", "abc"], "parallel must be a whole number from 1 to 32."],
  ])("rejects %j with the usage exit code", async (options, message) => {
    const result = await runCli(["run", ...options]);

    expect(result.exitCode).toBe(ExitCode.Usage);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
  });

  it.each([
    [["--seed", "0", "--trials", "0", "--parallel", "1"]],
    [["--seed", "4294967295", "--trials", "1000", "--parallel", "32"]],
  ])("accepts the bounds %j", async (options) => {
    const cwd = await temporaryDirectory();

    const result = await runCli(["run", ...options], { cwd });

    // Parsing succeeded: the run got as far as looking for scenarios.
    expect(result.stderr).toContain("[RUN_NO_SCENARIOS]");
    expect(result.stderr).not.toContain("must be a whole number");
  });

  it("explains how to start when there are no scenarios", async () => {
    const cwd = await temporaryDirectory();

    const result = await runCli(["run"], { cwd });

    expect(result).toEqual({
      exitCode: ExitCode.Usage,
      stdout: "",
      stderr:
        "error: No scenarios found: no *.scenario.ts files below the current directory. Create one with `backfilllab init`. [RUN_NO_SCENARIOS]\n",
    });
  });

  it("rejects a directory without scenarios and a missing file", async () => {
    const cwd = await temporaryDirectory();
    await mkdir(path.join(cwd, "empty"));

    const directory = await runCli(["run", "empty"], { cwd });
    const missing = await runCli(["run", "nope.scenario.ts"], { cwd });

    expect(directory.exitCode).toBe(ExitCode.Usage);
    expect(directory.stderr).toContain(
      "No *.scenario.ts files in empty. [RUN_NO_SCENARIOS]",
    );
    expect(missing.exitCode).toBe(ExitCode.Usage);
    expect(missing.stderr).toContain("[SCENARIO_NOT_FOUND]");
  });

  it("refuses two scenarios with the same name", async () => {
    const cwd = await temporaryDirectory();
    await writeFile(path.join(cwd, "a.scenario.mjs"), scenarioFile("same"));
    await writeFile(path.join(cwd, "b.scenario.mjs"), scenarioFile("same"));

    const result = await runCli(["run"], { cwd });

    expect(result.exitCode).toBe(ExitCode.Usage);
    expect(result.stderr).toContain(
      `Two scenarios are named "same" (${path.join(cwd, "a.scenario.mjs")} and ${path.join(cwd, "b.scenario.mjs")}). Give one a different name. [RUN_DUPLICATE_SCENARIO]`,
    );
  });

  it("loads a scenario named twice by different paths only once", async () => {
    const { cwd, startServer } = await oneScenario();

    const result = await runCli(
      ["run", "a.scenario.mjs", `./${path.join(".", "a.scenario.mjs")}`, cwd],
      { cwd, startServer },
    );

    expect(result.stderr).not.toContain("RUN_DUPLICATE_SCENARIO");
    expect(result.stderr).toContain("[DATABASE_START_FAILED]");
  });

  it("refuses to write two reports to stdout", async () => {
    const result = await runCli(["run", "--json", "-", "--markdown", "-"]);

    expect(result.exitCode).toBe(ExitCode.Usage);
    expect(result.stderr).toContain(
      'error: Only one report can be written to stdout ("-"); write the others to files. [RUN_STDOUT_CONFLICT]',
    );
  });

  it("reports a PostgreSQL server that cannot start, and writes no report", async () => {
    const { cwd, images, startServer } = await oneScenario();

    const result = await runCli(["run", "--json", "out.json"], {
      cwd,
      startServer,
    });

    expect(images).toEqual([DEFAULT_POSTGRES_IMAGE]);
    expect(result.exitCode).toBe(ExitCode.Failure);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `Starting disposable PostgreSQL (${DEFAULT_POSTGRES_IMAGE})…\nerror: Could not start a disposable PostgreSQL server. [DATABASE_START_FAILED]\n`,
    );
    expect(existsSync(path.join(cwd, "out.json"))).toBe(false);
  });

  it("starts the image given with --image instead of the scenario's", async () => {
    const { cwd, images, startServer } = await oneScenario();

    await runCli(["run", "--image", "postgres:17-alpine"], {
      cwd,
      startServer,
    });

    expect(images).toEqual(["postgres:17-alpine"]);
  });

  it("clears the status line before showing an error on a terminal", async () => {
    const { cwd, startServer } = await oneScenario();

    const result = await runCli(["run"], {
      cwd,
      startServer,
      interactive: true,
    });

    expect(result.stderr).toBe(
      `\r\u001b[2KStarting disposable PostgreSQL (${DEFAULT_POSTGRES_IMAGE})…\r\u001b[2Kerror: Could not start a disposable PostgreSQL server. [DATABASE_START_FAILED]\n`,
    );
  });

  it("stops without starting anything once interrupted", async () => {
    const { cwd, images, startServer } = await oneScenario();

    const result = await runCli(["run", "--json", "out.json"], {
      cwd,
      startServer,
      signal: AbortSignal.abort(),
    });

    expect(images).toEqual([]);
    expect(result).toEqual({
      exitCode: ExitCode.Interrupted,
      stdout: "",
      stderr:
        "error: Interrupted. Every disposable database and container was removed. [RUN_INTERRUPTED]\n",
    });
    expect(existsSync(path.join(cwd, "out.json"))).toBe(false);
  });
});
