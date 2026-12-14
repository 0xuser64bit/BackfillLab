import { describe, expect, it } from "vitest";
import {
  BackfillLabError,
  describeUnknownError,
  ExitCode,
} from "../../../src/shared/errors.ts";

describe("BackfillLabError", () => {
  it("is an Error carrying a stable code, an exit code and its cause", () => {
    const cause = new Error("connection refused");
    const error = new BackfillLabError("Could not reach the database.", {
      code: "DATABASE_UNREACHABLE",
      cause,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("BackfillLabError");
    expect(error.message).toBe("Could not reach the database.");
    expect(error.code).toBe("DATABASE_UNREACHABLE");
    expect(error.exitCode).toBe(ExitCode.Failure);
    expect(error.cause).toBe(cause);
  });
});

describe("describeUnknownError", () => {
  it("falls back to name and message when an Error has no stack", () => {
    const error = new RangeError("out of range");
    delete error.stack;

    expect(describeUnknownError(error)).toBe("RangeError: out of range");
  });

  it("stringifies thrown values that are not Errors", () => {
    expect(describeUnknownError(42)).toBe("Non-error value thrown: 42");
  });
});
