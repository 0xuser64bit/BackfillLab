import { describe, expect, it } from "vitest";
import {
  createLinePrefixer,
  createProgress,
} from "../../../src/cli/progress.ts";
import { trial } from "../../support/results.ts";

function capture(interactive: boolean) {
  let output = "";
  const progress = createProgress({
    interactive,
    write: (text) => {
      output += text;
    },
  });
  return { progress, output: () => output };
}

describe("createProgress", () => {
  it("writes one line per phase and only failed trials when not interactive", () => {
    const { progress, output } = capture(false);

    progress.onEvent({
      type: "server",
      image: "postgres:18",
      state: "starting",
    });
    progress.onEvent({
      type: "server",
      image: "postgres:18",
      state: "ready",
      version: "18.7",
    });
    progress.onEvent({
      type: "phase",
      scenario: "prices",
      phase: "trials",
      trials: 2,
    });
    progress.onEvent({
      type: "trial-finished",
      scenario: "prices",
      trial: trial({ id: "crash@1" }),
      finished: 1,
      total: 2,
    });
    progress.onEvent({
      type: "trial-finished",
      scenario: "prices",
      trial: trial({ id: "crash@2", passed: false }),
      finished: 2,
      total: 2,
    });
    progress.clear();

    expect(output()).toBe(
      [
        "Starting disposable PostgreSQL (postgres:18)…",
        "PostgreSQL 18.7 is ready.",
        "prices: running 2 trials…",
        "prices: crash@2 failed",
        "",
      ].join("\n"),
    );
  });

  it("rewrites a single status line on a terminal and clears it", () => {
    const { progress, output } = capture(true);

    progress.onEvent({ type: "phase", scenario: "prices", phase: "setup" });
    progress.onEvent({
      type: "trial-finished",
      scenario: "prices",
      trial: trial({ id: "crash@1" }),
      finished: 1,
      total: 4,
    });
    progress.clear();
    progress.clear();

    expect(output()).toBe(
      "\r\u001b[2Kprices: creating the schema and seed data…" +
        "\r\u001b[2Kprices: 1/4 trials done (crash@1 passed)" +
        "\r\u001b[2K",
    );
  });

  it("announces cleanup, and on a terminal skips the ready line and shouts failures", () => {
    const { progress, output } = capture(true);

    progress.onEvent({
      type: "server",
      image: "postgres:18",
      state: "ready",
      version: "18.7",
    });
    progress.onEvent({
      type: "trial-finished",
      scenario: "prices",
      trial: trial({ id: "crash@2", passed: false }),
      finished: 2,
      total: 4,
    });
    progress.onEvent({
      type: "server",
      image: "postgres:18",
      state: "stopping",
    });

    expect(output()).toBe(
      "\r\u001b[2Kprices: 2/4 trials done (crash@2 FAILED)" +
        "\r\u001b[2KRemoving disposable databases…",
    );
  });
});

describe("createLinePrefixer", () => {
  it("prefixes whole lines, holding a partial line until it completes", () => {
    let output = "";
    const lines = createLinePrefixer((text) => {
      output += text;
    });

    lines.write("clean stdout", "batch 1\nbat");
    lines.write("clean stderr", "warning\n");
    lines.write("clean stdout", "ch 2\n");
    lines.write("clean stdout", "done");
    lines.flush();
    lines.flush();

    expect(output).toBe(
      [
        "[clean stdout] batch 1",
        "[clean stderr] warning",
        "[clean stdout] batch 2",
        "[clean stdout] done",
        "",
      ].join("\n"),
    );
  });
});
