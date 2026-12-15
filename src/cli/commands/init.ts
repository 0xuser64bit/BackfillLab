import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import { EXAMPLE_FILES } from "../../scaffold/templates.ts";
import { BackfillLabError } from "../../shared/errors.ts";
import type { ProgramContext } from "../program.ts";

export function registerInitCommand(
  program: Command,
  context: ProgramContext,
): void {
  program
    .command("init")
    .description("Create an example scenario to start from.")
    .argument("[directory]", "where to create it", "backfills")
    .action(async (directory: string) => {
      const root = path.resolve(context.cwd, directory);
      const targets = EXAMPLE_FILES.map((file) => ({
        absolute: path.join(root, file.path),
        content: file.content,
      }));
      const existing = targets.filter((target) => existsSync(target.absolute));
      if (existing.length > 0) {
        throw new BackfillLabError(
          `Not overwriting existing files: ${existing.map((target) => relative(context.cwd, target.absolute)).join(", ")}.`,
          { code: "INIT_FILE_EXISTS" },
        );
      }
      for (const target of targets) {
        await mkdir(path.dirname(target.absolute), { recursive: true });
        await writeFile(target.absolute, target.content, { flag: "wx" });
      }

      const shown = relative(context.cwd, root);
      context.output.writeOut(
        [
          `Created an example scenario in ${shown}/:`,
          ...targets.map(
            (target) => `  ${relative(context.cwd, target.absolute)}`,
          ),
          "",
          "Next:",
          "  npm install --save-dev pg     # the example backfill uses it",
          "  npx backfilllab doctor        # checks that Docker can start PostgreSQL",
          `  npx backfilllab run ${shown}`,
          "",
        ].join("\n"),
      );
    });
}

function relative(cwd: string, file: string): string {
  return (path.relative(cwd, file) || ".").split(path.sep).join("/");
}
