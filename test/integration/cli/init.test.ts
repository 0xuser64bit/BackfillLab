import { symlink } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { RunReport } from "../../../src/reporting/report.ts";
import { ExitCode } from "../../../src/shared/errors.ts";
import {
  REPOSITORY,
  runCliOnTestServer,
} from "../../support/cli-integration.ts";
import { temporaryDirectory } from "../../support/temporary-directory.ts";

describe("backfilllab init (end to end)", () => {
  it("creates an example that runs and passes as written", async () => {
    const cwd = await temporaryDirectory();
    // Stands in for `npm install --save-dev pg`, which the next steps ask for.
    await symlink(
      path.join(REPOSITORY, "node_modules"),
      path.join(cwd, "node_modules"),
    );

    const init = await runCliOnTestServer(["init"], { cwd });
    const run = await runCliOnTestServer(
      ["run", "backfills", "--seed", "1", "--json", "-"],
      { cwd },
    );

    expect(init.exitCode).toBe(ExitCode.Success);
    expect(run.stderr).not.toContain("error:");
    expect(run.exitCode).toBe(ExitCode.Success);
    const report = JSON.parse(run.stdout) as RunReport;
    expect(report.summary).toMatchObject({
      scenarios: 1,
      passed: 1,
      failedTrials: 0,
    });
    // The example exercises every kind of trial, not just a clean run.
    expect(
      new Set(report.scenarios[0]?.trials.map((trial) => trial.kind)),
    ).toEqual(new Set(["clean", "fault", "rerun", "concurrent"]));
  });
});
