import { describe, expect, it } from "vitest";
import type { TrialResult } from "../../../src/engine/result.ts";
import {
  describeSample,
  describeTable,
  describeTrial,
  formatDuration,
  plural,
  showValue,
} from "../../../src/reporting/format.ts";
import type { TrialReport } from "../../../src/reporting/report.ts";
import {
  DIVERGED_PRODUCTS,
  faultTrial,
  notReachedTrial,
  report,
  scenario,
  trial,
} from "../../support/results.ts";

function reported(result: TrialResult): TrialReport {
  const first = report(scenario({ trials: [result] })).scenarios[0]?.trials[0];
  if (first === undefined) {
    throw new Error("no trial");
  }
  return first;
}

describe("formatDuration", () => {
  it.each([
    [850, "850ms"],
    [999, "999ms"],
    [999.6, "1.0s"],
    [1000, "1.0s"],
    [4210, "4.2s"],
    [59_940, "59.9s"],
    [59_960, "1m 00s"],
    [60_000, "1m 00s"],
    [119_600, "2m 00s"],
    [125_000, "2m 05s"],
  ])("shows %i ms as %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe("plural", () => {
  it("uses the singular for one and the plural otherwise", () => {
    expect(plural(1, "row")).toBe("1 row");
    expect(plural(0, "row")).toBe("0 rows");
    expect(plural(2, "match", "matches")).toBe("2 matches");
  });
});

describe("describeTrial", () => {
  it.each<[string, TrialResult]>([
    ["clean run: 5 commits, 34 rows written", trial()],
    [
      "clean run: 5 commits, at least 34 rows written (2 commits with an unknown row count)",
      trial({ execution: { uncountedCommits: 2 } }),
    ],
    [
      "clean run: 5 commits, at least 34 rows written (1 commit with an unknown row count)",
      trial({ execution: { uncountedCommits: 1 } }),
    ],
    [
      "clean run: 5 commits, rows written unknown (5 commits with an unknown row count)",
      trial({
        execution: { rowsWritten: 0, largestCommit: 0, uncountedCommits: 5 },
      }),
    ],
    ["process killed after commit 3, 1 restart", faultTrial("crash", 3)],
    [
      "connections dropped after commit 2, 1 restart",
      faultTrial("ambiguous-commit", 2),
    ],
    [
      "connections dropped before commit 4, 1 restart",
      faultTrial("connection-loss", 4),
    ],
    [
      "statement cancelled by statement timeout at commit 2, 1 restart",
      faultTrial("statement-timeout", 2),
    ],
    [
      "statement cancelled by lock timeout at commit 3, 1 restart",
      faultTrial("lock-timeout", 3),
    ],
    [
      "process killed after commit 9: never reached (the backfill made 5 commits)",
      notReachedTrial("crash", 9),
    ],
    [
      "second run on the finished result: 0 commits",
      trial({ id: "rerun", kind: "rerun", execution: { commits: 0 } }),
    ],
    [
      "with application writes: 120 statements ran alongside",
      trial({
        id: "concurrent",
        kind: "concurrent",
        observations: {
          ...trial().observations,
          workload: { statements: 120, failedStatements: 0, errors: [] },
        },
      }),
    ],
    [
      "with application writes: 120 statements ran alongside, 3 statements failed",
      trial({
        id: "concurrent",
        kind: "concurrent",
        observations: {
          ...trial().observations,
          workload: {
            statements: 120,
            failedStatements: 3,
            errors: [{ code: "55P03", message: "lock timeout", count: 3 }],
          },
        },
      }),
    ],
  ])("describes “%s”", (text, result) => {
    expect(describeTrial(reported(result))).toBe(text);
  });
});

describe("describeTable", () => {
  const base = DIVERGED_PRODUCTS.difference;
  if (base === undefined) {
    throw new Error("fixture has no difference");
  }

  it("tells not-applied from diverged changes, and counts missing and extra rows", () => {
    expect(
      describeTable({
        ...DIVERGED_PRODUCTS,
        difference: {
          ...base,
          changed: 5,
          notApplied: 2,
          missing: 1,
          extra: 3,
          missingColumns: ["price_cents"],
        },
      }),
    ).toBe(
      "public.products: 5 rows changed (2 not applied, 3 changed differently); 1 row missing; 3 extra rows; missing 1 column: price_cents",
    );
  });

  it("describes schema drift, missing and unexpected tables", () => {
    expect(
      describeTable({
        table: "public.products",
        status: "different",
        typeChanges: [{ column: "price", expected: "numeric", actual: "text" }],
        extraColumns: ["tmp"],
      }),
    ).toBe(
      "public.products: price is text, expected numeric; extra 1 column: tmp",
    );
    expect(describeTable({ table: "public.a", status: "missing" })).toBe(
      "public.a: table is missing",
    );
    expect(describeTable({ table: "public.b", status: "unexpected" })).toBe(
      "public.b: table exists only in this trial",
    );
    expect(
      describeTable({
        table: "public.c",
        status: "different",
        unreadable: "permission denied",
      }),
    ).toBe("public.c: cannot be read: permission denied");
    expect(describeTable({ table: "public.d", status: "different" })).toBe(
      "public.d: contents differ",
    );
  });
});

describe("describeSample", () => {
  it("shows a changed row with its original value", () => {
    const sample = DIVERGED_PRODUCTS.difference?.samples[0];
    if (sample === undefined) {
      throw new Error("fixture has no sample");
    }

    expect(describeSample(sample)).toBe(
      "id=1  changed  price: expected 125.00, got 12500.00 (originally 1.25)",
    );
  });

  it("shows missing, extra and not-applied rows", () => {
    expect(
      describeSample({
        kind: "missing",
        key: "id=2",
        columns: [{ column: "price", expected: "250.00", actual: null }],
      }),
    ).toBe("id=2  missing row  price=250.00");
    expect(
      describeSample({
        kind: "extra",
        key: "id=31",
        columns: [{ column: "price", expected: null, actual: null }],
      }),
    ).toBe("id=31  extra row  price=NULL");
    expect(
      describeSample({
        kind: "changed",
        key: "id=3",
        cause: "not-applied",
        columns: [
          {
            column: "price",
            expected: "375.00",
            actual: "3.75",
            original: "3.75",
          },
        ],
      }),
    ).toBe(
      "id=3  not applied  price: expected 375.00, got 3.75 (originally 3.75)",
    );
  });

  it("shows at most four columns", () => {
    const columns = ["a", "b", "c", "d", "e", "f"].map((column) => ({
      column,
      expected: "1",
      actual: "2",
    }));

    expect(
      describeSample({
        kind: "changed",
        key: "id=1",
        cause: "diverged",
        columns,
      }),
    ).toMatch(/d: expected 1, got 2 \(\+2 more\)$/);
  });
});

describe("showValue", () => {
  it("shows NULL and shortens long values", () => {
    expect(showValue(null)).toBe("NULL");
    expect(showValue("x".repeat(60))).toBe("x".repeat(60));
    expect(showValue("x".repeat(61))).toBe(`${"x".repeat(57)}…`);
    expect(showValue("short")).toBe("short");
  });
});
