import { describe, expect, it, vi } from "vitest";
import { readEnvironment } from "../../../src/cli/environment.ts";

// vitest.config.ts restores stubbed variables after each test (unstubEnvs).
describe("readEnvironment", () => {
  it("reads color preferences and the GitHub job summary file", () => {
    vi.stubEnv("NO_COLOR", "1");
    vi.stubEnv("FORCE_COLOR", "0");
    vi.stubEnv("GITHUB_STEP_SUMMARY", "/tmp/summary.md");

    expect(readEnvironment()).toMatchObject({
      noColor: true,
      forceColor: false,
      stepSummary: "/tmp/summary.md",
    });
  });

  it("treats empty values as unset", () => {
    vi.stubEnv("NO_COLOR", "");
    vi.stubEnv("FORCE_COLOR", "1");
    vi.stubEnv("GITHUB_STEP_SUMMARY", "");

    expect(readEnvironment()).toMatchObject({
      noColor: false,
      forceColor: true,
      stepSummary: undefined,
    });
  });

  it("treats missing values as unset", () => {
    vi.stubEnv("NO_COLOR", undefined);
    vi.stubEnv("FORCE_COLOR", undefined);
    vi.stubEnv("GITHUB_STEP_SUMMARY", undefined);

    expect(readEnvironment()).toMatchObject({
      noColor: false,
      forceColor: false,
      stepSummary: undefined,
    });
  });

  it("snapshots the variables, so later changes do not leak in", () => {
    vi.stubEnv("BACKFILLLAB_TEST_VARIABLE", "before");
    const environment = readEnvironment();
    vi.stubEnv("BACKFILLLAB_TEST_VARIABLE", "after");

    expect(environment.variables["BACKFILLLAB_TEST_VARIABLE"]).toBe("before");
  });
});
