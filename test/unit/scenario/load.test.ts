import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { splitCommandLine } from "../../../src/scenario/command-line.ts";
import {
  discoverScenarioFiles,
  loadScenario,
} from "../../../src/scenario/load.ts";
import { loadScenarioInNode } from "../../support/load-in-node.ts";
import { temporaryDirectory } from "../../support/temporary-directory.ts";

const directory = mkdtempSync(path.join(tmpdir(), "bfl-load-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function write(relative: string, content: string): string {
  const target = path.join(directory, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

describe("loadScenario", () => {
  it("imports a TypeScript scenario and validates its default export", async () => {
    write("schema.sql", "CREATE TABLE t (id int);");
    write(
      "typed.scenario.ts",
      `import type { ScenarioDefinition } from "backfilllab";
       interface Extra { readonly note: string }
       const extra: Extra = { note: "type annotations are stripped" };
       export default {
         name: extra.note,
         schema: "schema.sql",
         backfill: { command: ["node", "backfill.ts"] },
       } satisfies ScenarioDefinition;`,
    );

    const scenario = await loadScenario("typed.scenario.ts", directory);

    expect(scenario.name).toBe("type annotations are stripped");
    expect(scenario.file).toBe(path.join(directory, "typed.scenario.ts"));
  });

  it("reports a missing file as a usage error", async () => {
    await expect(
      loadScenario("absent.scenario.ts", directory),
    ).rejects.toMatchObject({
      code: "SCENARIO_NOT_FOUND",
      exitCode: 2,
    });
  });

  it("reports a file that cannot be imported", async () => {
    write("broken.scenario.ts", "export default {");

    await expect(
      loadScenario("broken.scenario.ts", directory),
    ).rejects.toMatchObject({
      code: "SCENARIO_LOAD_FAILED",
      exitCode: 2,
      // A plain syntax error is not a CommonJS problem.
      message: expect.not.stringContaining("CommonJS"),
    });
  });

  it("says how to fix a scenario that Node.js loads as CommonJS", {
    timeout: 30_000,
  }, async () => {
    // What `npm init --yes` writes: Node.js then loads .ts and .js files as
    // CommonJS.
    const cwd = await temporaryDirectory();
    await writeFile(
      path.join(cwd, "package.json"),
      JSON.stringify({ type: "commonjs" }),
    );
    await writeFile(path.join(cwd, "schema.sql"), "CREATE TABLE t (id int);");
    const scenario = `export default {
        schema: "schema.sql",
        backfill: { command: ["node", "backfill.mjs"] },
      };`;
    for (const extension of ["ts", "js", "mts"]) {
      await writeFile(path.join(cwd, `plain.scenario.${extension}`), scenario);
    }

    for (const [file, renamed] of [
      ["plain.scenario.ts", "plain.scenario.mts"],
      ["plain.scenario.js", "plain.scenario.mjs"],
    ] as const) {
      await expect(loadScenarioInNode(file, cwd)).rejects.toMatchObject({
        stderr: expect.stringMatching(
          new RegExp(
            `Node\\.js loaded it as CommonJS: rename it to ${renamed.replaceAll(".", "\\.")}, or add "type": "module" to your package\\.json\\.[\\s\\S]*SCENARIO_LOAD_FAILED`,
          ),
        ),
      });
    }
    // The rename the message suggests is enough on its own.
    await expect(loadScenarioInNode("plain.scenario.mts", cwd)).resolves.toBe(
      "plain",
    );
  });

  it("requires a default export", async () => {
    write("named.scenario.mjs", "export const scenario = {};");

    await expect(
      loadScenario("named.scenario.mjs", directory),
    ).rejects.toMatchObject({
      code: "SCENARIO_INVALID",
      message: expect.stringContaining("has no default export"),
    });
  });
});

describe("discoverScenarioFiles", () => {
  it("finds scenario files in nested directories and skips dependencies and builds", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bfl-discover-"));
    try {
      for (const relative of [
        "backfills/a.scenario.ts",
        "backfills/nested/b.scenario.mjs",
        "c.scenario.js",
        "backfills/helper.ts",
        "node_modules/pkg/x.scenario.ts",
        "dist/y.scenario.js",
      ]) {
        mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
        writeFileSync(path.join(root, relative), "");
      }

      expect(await discoverScenarioFiles(root)).toEqual([
        path.join("backfills", "a.scenario.ts"),
        path.join("backfills", "nested", "b.scenario.mjs"),
        "c.scenario.js",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("splitCommandLine", () => {
  it.each([
    ["node backfill.ts", ["node", "backfill.ts"]],
    [
      "  node   backfill.ts  --batch 500 ",
      ["node", "backfill.ts", "--batch", "500"],
    ],
    [
      `python "my script.py" --label 'a b' ""`,
      ["python", "my script.py", "--label", "a b", ""],
    ],
    ["", []],
  ])("splits %j", (line, words) => {
    expect(splitCommandLine(line)).toEqual(words);
  });

  it("rejects an unterminated quote", () => {
    expect(splitCommandLine('node "backfill.ts')).toBeUndefined();
  });
});
