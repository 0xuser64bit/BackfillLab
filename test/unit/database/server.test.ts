import { describe, expect, it } from "vitest";
import { describeStartFailure } from "../../../src/database/server.ts";

describe("describeStartFailure", () => {
  it("explains a missing container runtime", () => {
    const cause = new Error(
      "Could not find a working container runtime strategy",
    );

    const error = describeStartFailure("postgres:18.7-alpine", cause);

    expect(error).toMatchObject({
      code: "DATABASE_RUNTIME_UNAVAILABLE",
      cause,
    });
    expect(error.message).toContain("Start Docker");
    expect(error.message).toContain("backfilllab doctor");
  });

  it("points at the image when the runtime works but the start fails", () => {
    const cause = new Error(
      "(HTTP code 500) server error - pull access denied for nope\nmore detail",
    );

    const error = describeStartFailure("nope:1", cause);

    expect(error).toMatchObject({ code: "DATABASE_START_FAILED", cause });
    expect(error.message).toContain('Check that the image "nope:1" exists');
    expect(error.message).not.toContain("more detail");
  });
});
