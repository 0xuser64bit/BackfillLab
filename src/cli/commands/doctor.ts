import type { Command } from "commander";
import { createDatabaseManager } from "../../database/manager.ts";
import { DEFAULT_POSTGRES_IMAGE } from "../../database/server.ts";
import { formatDuration } from "../../reporting/format.ts";
import { BackfillLabError } from "../../shared/errors.ts";
import type { ProgramContext } from "../program.ts";

/** Oldest Node.js major version BackfillLab supports (see package.json). */
export const MINIMUM_NODE_MAJOR = 26;

export function registerDoctorCommand(
  program: Command,
  context: ProgramContext,
): void {
  program
    .command("doctor")
    .description(
      "Check that this machine can run scenarios: Node.js, Docker and the PostgreSQL image.",
    )
    .option(
      "--image <image>",
      "PostgreSQL image to try",
      DEFAULT_POSTGRES_IMAGE,
    )
    .action(async (options: { image: string }) => {
      const { output } = context;
      let failed = false;
      const report = (ok: boolean, text: string) => {
        failed ||= !ok;
        output.writeOut(`${ok ? "✓" : "✗"} ${text}\n`);
      };

      const major = Number(context.nodeVersion.split(".")[0]);
      report(
        major >= MINIMUM_NODE_MAJOR,
        major >= MINIMUM_NODE_MAJOR
          ? `Node.js ${context.nodeVersion}`
          : `Node.js ${context.nodeVersion} is too old: BackfillLab needs ${MINIMUM_NODE_MAJOR} or later.`,
      );

      output.writeErr(`Starting ${options.image}…\n`);
      const started = performance.now();
      try {
        const server = await context.startServer(options.image);
        try {
          const manager = await createDatabaseManager(server);
          try {
            const database = await manager.createDatabase("trial");
            await manager.dropDatabase(database);
            report(
              true,
              `Docker started ${options.image} (PostgreSQL ${manager.serverVersion}) and created a disposable database in ${formatDuration(performance.now() - started)}`,
            );
          } finally {
            await manager.close();
          }
        } finally {
          await server.stop();
        }
      } catch (error) {
        if (!(error instanceof BackfillLabError)) {
          throw error;
        }
        report(false, error.message);
      }

      if (failed) {
        throw new BackfillLabError("Some checks failed.", {
          code: "DOCTOR_FAILED",
        });
      }
      output.writeOut("Ready. Next: backfilllab init\n");
    });
}
