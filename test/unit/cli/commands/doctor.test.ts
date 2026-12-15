import { describe, expect, it } from "vitest";
import { BackfillLabError, ExitCode } from "../../../../src/shared/errors.ts";
import { runCli } from "../../../support/cli.ts";

describe("backfilllab doctor", () => {
  it("reports every failed check and exits with the failure code", async () => {
    const images: string[] = [];

    const result = await runCli(["doctor", "--image", "postgres:13-alpine"], {
      nodeVersion: "24.1.0",
      startServer: (image) => {
        images.push(image);
        return Promise.reject(
          new BackfillLabError(
            "Could not start a disposable PostgreSQL server.",
            {
              code: "DATABASE_START_FAILED",
            },
          ),
        );
      },
    });

    expect(images).toEqual(["postgres:13-alpine"]);
    expect(result).toEqual({
      exitCode: ExitCode.Failure,
      stdout: [
        "✗ Node.js 24.1.0 is too old: BackfillLab needs 26 or later.",
        "✗ Could not start a disposable PostgreSQL server.",
        "",
      ].join("\n"),
      stderr:
        "Starting postgres:13-alpine…\nerror: Some checks failed. [DOCTOR_FAILED]\n",
    });
  });

  it("treats an unexpected error as a bug, not as a failed check", async () => {
    const result = await runCli(["doctor"], {
      nodeVersion: "26.12.1",
      startServer: () => Promise.reject(new TypeError("boom")),
    });

    expect(result.exitCode).toBe(ExitCode.Failure);
    expect(result.stdout).toBe("✓ Node.js 26.12.1\n");
    expect(result.stderr).toContain(
      "Unexpected internal error. This is a bug in BackfillLab.",
    );
  });

  it("accepts the oldest supported Node.js", async () => {
    const result = await runCli(["doctor"], {
      nodeVersion: "26.0.0",
      startServer: () => Promise.reject(new TypeError("stop here")),
    });

    expect(result.stdout).toBe("✓ Node.js 26.0.0\n");
  });

  it("takes no arguments", async () => {
    const result = await runCli(["doctor", "x"]);

    expect(result.exitCode).toBe(ExitCode.Usage);
    expect(result.stderr).toContain("too many arguments for 'doctor'");
  });
});
