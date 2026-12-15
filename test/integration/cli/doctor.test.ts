import { describe, expect, it } from "vitest";
import { DEFAULT_POSTGRES_IMAGE } from "../../../src/database/server.ts";
import { ExitCode } from "../../../src/shared/errors.ts";
import { runCliOnTestServer } from "../../support/cli-integration.ts";
import { testPostgresServer } from "../../support/postgres-server.ts";

describe("backfilllab doctor (end to end)", () => {
  it("passes on a machine that can run scenarios, and stops its server", async () => {
    const stopped: string[] = [];

    const result = await runCliOnTestServer(["doctor"], {
      startServer: (image) =>
        Promise.resolve({
          ...testPostgresServer(),
          stop: async () => {
            stopped.push(image);
          },
        }),
    });

    expect(result.exitCode).toBe(ExitCode.Success);
    expect(result.stdout).toMatch(
      /^✓ Node\.js \d+\.\d+\.\d+\n✓ Docker started postgres:\S+ \(PostgreSQL \d+\.\d+\) and created a disposable database in \d+(ms|\.\ds)\nReady\. Next: backfilllab init\n$/,
    );
    expect(result.stderr).not.toContain("error:");
    expect(stopped).toEqual([DEFAULT_POSTGRES_IMAGE]);
  });
});
