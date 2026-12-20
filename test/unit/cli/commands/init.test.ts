import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EXAMPLE_FILES } from "../../../../src/scaffold/templates.ts";
import { discoverScenarioFiles } from "../../../../src/scenario/load.ts";
import { ExitCode } from "../../../../src/shared/errors.ts";
import { runCli } from "../../../support/cli.ts";
import { loadScenarioInNode } from "../../../support/load-in-node.ts";
import { temporaryDirectory } from "../../../support/temporary-directory.ts";

describe("backfilllab init", () => {
  it("creates a complete example scenario and says what to do next", async () => {
    const cwd = await temporaryDirectory();

    const result = await runCli(["init"], { cwd });

    expect(result).toEqual({
      exitCode: ExitCode.Success,
      stderr: "",
      stdout: [
        "Created an example scenario in backfills/:",
        "  backfills/example.scenario.mts",
        "  backfills/example/schema.sql",
        "  backfills/example/seed.sql",
        "  backfills/example/backfill.mjs",
        "",
        "Next:",
        "  npm install --save-dev pg     # the example backfill uses it",
        "  npx backfilllab doctor        # checks that Docker can start PostgreSQL",
        "  npx backfilllab run backfills",
        "",
      ].join("\n"),
    });
    for (const file of EXAMPLE_FILES) {
      expect(
        await readFile(path.join(cwd, "backfills", file.path), "utf8"),
      ).toBe(file.content);
    }
  });

  it("writes a scenario that loads in a CommonJS package", {
    timeout: 30_000,
  }, async () => {
    // What `npm init --yes` writes: Node.js then loads .ts files as CommonJS.
    const cwd = await temporaryDirectory();
    await writeFile(
      path.join(cwd, "package.json"),
      JSON.stringify({ name: "app", type: "commonjs" }),
    );

    const result = await runCli(["init"], { cwd });
    const scenarios = await discoverScenarioFiles(cwd);

    expect(result.exitCode).toBe(ExitCode.Success);
    expect(scenarios).toHaveLength(1);
    await expect(loadScenarioInNode(scenarios[0] ?? "", cwd)).resolves.toBe(
      "example",
    );
  });

  it("creates it in the directory given", async () => {
    const cwd = await temporaryDirectory();

    const result = await runCli(["init", "db/backfills"], { cwd });

    expect(result.stdout).toContain(
      "Created an example scenario in db/backfills/:",
    );
    expect(result.stdout).toContain("  npx backfilllab run db/backfills");
    expect(
      await readFile(
        path.join(cwd, "db/backfills/example.scenario.mts"),
        "utf8",
      ),
    ).toContain("satisfies ScenarioDefinition");
  });

  it("writes nothing when any of its files exists", async () => {
    const cwd = await temporaryDirectory();
    const seed = path.join(cwd, "backfills/example/seed.sql");
    await mkdir(path.dirname(seed), { recursive: true });
    await writeFile(seed, "-- mine\n");

    const result = await runCli(["init"], { cwd });

    expect(result).toEqual({
      exitCode: ExitCode.Failure,
      stdout: "",
      stderr:
        "error: Not overwriting existing files: backfills/example/seed.sql. [INIT_FILE_EXISTS]\n",
    });
    expect(await readFile(seed, "utf8")).toBe("-- mine\n");
    expect(existsSync(path.join(cwd, "backfills/example.scenario.mts"))).toBe(
      false,
    );
    expect(existsSync(path.join(cwd, "backfills/example/schema.sql"))).toBe(
      false,
    );
  });

  it("takes at most one directory", async () => {
    const result = await runCli(["init", "a", "b"]);

    expect(result.exitCode).toBe(ExitCode.Usage);
    expect(result.stderr).toContain("too many arguments for 'init'");
  });
});
