import { describe, expect, it } from "vitest";
import type { TrialResult } from "../../../src/engine/result.ts";
import { hintsFor } from "../../../src/reporting/hints.ts";
import type { FaultKind } from "../../../src/scenario/definition.ts";
import type { TableComparison } from "../../../src/verification/compare.ts";
import {
  attempt,
  DIVERGED_PRODUCTS,
  divergedTrial,
  faultTrial,
  scenario,
  trial,
} from "../../support/results.ts";

function titles(trials: TrialResult[]): string[] {
  return hintsFor(scenario({ trials })).map((hint) => hint.title);
}

function withDifference(
  difference: Partial<NonNullable<TableComparison["difference"]>>,
): TableComparison {
  const base = DIVERGED_PRODUCTS.difference;
  if (base === undefined) {
    throw new Error("fixture has no difference");
  }
  return {
    ...DIVERGED_PRODUCTS,
    difference: { ...base, changed: 0, ...difference },
  };
}

function failingFault(kind: FaultKind, table: TableComparison): TrialResult {
  return faultTrial(kind, 3, {
    passed: false,
    failures: [{ check: "state", message: "differs" }],
    state: { matches: false, tables: [table] },
  });
}

describe("hintsFor", () => {
  it("gives no hints when every trial passed", () => {
    expect(titles([trial(), faultTrial("crash", 3)])).toEqual([]);
  });

  it("names every trial behind a hint", () => {
    const hints = hintsFor(
      scenario({
        trials: [
          trial(),
          divergedTrial(),
          faultTrial("crash", 4),
          { ...divergedTrial(), id: "crash@5" },
        ],
      }),
    );

    expect(hints).toEqual([
      expect.objectContaining({
        title: "Work is applied twice after a restart",
        trials: ["crash@3", "crash@5"],
      }),
    ]);
  });

  it.each<[string, TrialResult]>([
    [
      "The backfill fails without any fault",
      trial({
        passed: false,
        failures: [{ check: "execution", message: "failed (exit status 1)" }],
      }),
    ],
    [
      "Wrong even without interruptions",
      trial({
        passed: false,
        failures: [{ check: "invariant", message: "3 rows violate it" }],
      }),
    ],
    [
      "Work is skipped after an interruption",
      failingFault("crash", withDifference({ changed: 4, notApplied: 4 })),
    ],
    [
      "Rows are lost or duplicated after an interruption",
      failingFault("crash", withDifference({ extra: 2 })),
    ],
    [
      "Running it again changes data",
      trial({
        id: "rerun",
        kind: "rerun",
        passed: false,
        failures: [{ check: "state", message: "differs" }],
      }),
    ],
    [
      "It overwrites concurrent application writes",
      trial({
        id: "concurrent",
        kind: "concurrent",
        passed: false,
        failures: [{ check: "invariant", message: "1 row violates it" }],
      }),
    ],
    [
      "It does not recover from interruptions",
      faultTrial("crash", 2, {
        passed: false,
        failures: [{ check: "execution", message: "still failed" }],
        execution: {
          outcome: "failed",
          attempts: [],
          commits: 2,
          rowsWritten: 0,
          largestCommit: 0,
          durationMs: 1,
        },
      }),
    ],
    [
      "It hangs",
      faultTrial("crash", 2, {
        passed: false,
        failures: [{ check: "execution", message: "timed out" }],
        execution: {
          outcome: "timed-out",
          attempts: [],
          commits: 2,
          rowsWritten: 0,
          largestCommit: 0,
          durationMs: 1,
        },
      }),
    ],
    [
      "Batches are too large",
      trial({
        passed: false,
        failures: [
          {
            check: "limit",
            message: "3 commits wrote more than 5 rows (largest: commit 4)",
          },
        ],
      }),
    ],
    [
      "It blocks the application",
      trial({
        passed: false,
        failures: [
          {
            check: "limit",
            message: "took locks that block application reads or writes",
          },
        ],
      }),
    ],
    [
      "Transactions stay open too long",
      trial({
        passed: false,
        failures: [
          {
            check: "limit",
            message: "1 commit ran longer than 25ms (longest: commit 2, 80ms)",
          },
        ],
      }),
    ],
    [
      "Application statements failed during the backfill",
      trial({
        id: "concurrent",
        kind: "concurrent",
        passed: false,
        failures: [
          {
            check: "execution",
            message:
              "the application workload had 2 failed statements while the backfill ran (first: 55P03: canceling statement due to lock timeout)",
          },
        ],
      }),
    ],
  ])("suggests only “%s”", (title, failing) => {
    expect(titles([failing])).toEqual([title]);
  });

  it("points out a swallowed statement error when the struck attempt exited cleanly", () => {
    const swallowed = (
      kind: "statement-timeout" | "lock-timeout",
    ): TrialResult =>
      faultTrial(kind, 2, {
        passed: false,
        failures: [{ check: "state", message: "differs" }],
        execution: {
          outcome: "completed",
          attempts: [
            attempt({
              struck: true,
              commits: 2,
              result: {
                exitCode: 0,
                signal: null,
                killed: false,
              },
            }),
          ],
          commits: 2,
          rowsWritten: 0,
          largestCommit: 1,
          durationMs: 100,
        },
      });

    expect(
      titles([swallowed("statement-timeout"), swallowed("lock-timeout")]),
    ).toEqual(["A failed statement was ignored"]);
  });

  it("does not blame an ignored statement when the failed attempt restarted", () => {
    const restarted = faultTrial("statement-timeout", 2, {
      passed: false,
      failures: [{ check: "state", message: "differs" }],
      state: { matches: false, tables: [DIVERGED_PRODUCTS] },
    });

    expect(titles([restarted])).toEqual([
      "Work is applied twice after a restart",
    ]);
  });

  it("explains ambiguous commits on top of the state they left", () => {
    expect(
      titles([failingFault("ambiguous-commit", DIVERGED_PRODUCTS)]),
    ).toEqual([
      "Work is applied twice after a restart",
      "A COMMIT that reported an error had succeeded",
    ]);
  });

  describe("blocking lock advice", () => {
    function blockingLockTrial(
      locks: readonly { tag: string; sql: string }[],
    ): TrialResult {
      return trial({
        passed: false,
        failures: [
          {
            check: "limit",
            message: `took locks that block application reads or writes: ${locks.map((lock) => lock.tag).join(", ")}`,
          },
        ],
        observations: {
          connections: 1,
          statements: 12,
          errors: [],
          schemaChanges: [],
          blockingLocks: locks,
          protocolErrors: 0,
        },
      });
    }

    function blockingDetail(trials: TrialResult[]): string | undefined {
      return hintsFor(scenario({ trials })).find(
        (hint) => hint.title === "It blocks the application",
      )?.detail;
    }

    const FALLBACK = "on whole tables";
    const MARKERS = {
      lockTable: "keyset batches",
      schemaChange: "CREATE INDEX CONCURRENTLY",
      exclusive: "maintenance window",
    } as const;

    function expectOnly(
      detail: string | undefined,
      branch: keyof typeof MARKERS,
    ): void {
      expect(detail).toContain(MARKERS[branch]);
      expect(detail).not.toContain(FALLBACK);
      for (const [other, marker] of Object.entries(MARKERS)) {
        if (other !== branch) {
          expect(detail).not.toContain(marker);
        }
      }
    }

    it("suggests keyset batches for an explicit LOCK TABLE", () => {
      const detail = blockingDetail([
        blockingLockTrial([
          {
            tag: "LOCK TABLE",
            sql: "LOCK TABLE public.articles IN ACCESS EXCLUSIVE MODE",
          },
        ]),
      ]);

      expectOnly(detail, "lockTable");
      expect(detail).toContain("idempotent");
    });

    it.each([
      ["ALTER TABLE", "ALTER TABLE public.articles ADD COLUMN slug text"],
      ["CREATE INDEX", "CREATE INDEX accounts_email ON accounts (email)"],
      ["DROP INDEX", "DROP INDEX accounts_email"],
      ["REINDEX", "REINDEX TABLE public.accounts"],
      [
        "REFRESH MATERIALIZED VIEW",
        "REFRESH MATERIALIZED VIEW public.account_totals",
      ],
    ])("suggests online schema changes for %s", (tag, sql) => {
      const detail = blockingDetail([blockingLockTrial([{ tag, sql }])]);

      expectOnly(detail, "schemaChange");
      expect(detail).toContain("NOT VALID");
      expect(detail).toContain("keep schema changes out of the backfill");
    });

    it.each([
      ["TRUNCATE", "TRUNCATE public.articles"],
      ["DROP TABLE", "DROP TABLE public.articles_old"],
      ["CLUSTER", "CLUSTER public.articles USING articles_pkey"],
      ["VACUUM", "VACUUM FULL public.articles"],
    ])("suggests a maintenance window for %s", (tag, sql) => {
      const detail = blockingDetail([blockingLockTrial([{ tag, sql }])]);

      expectOnly(detail, "exclusive");
    });

    it("includes both parts for LOCK TABLE together with a schema change", () => {
      const detail = blockingDetail([
        blockingLockTrial([
          {
            tag: "LOCK TABLE",
            sql: "LOCK TABLE public.articles IN ACCESS EXCLUSIVE MODE",
          },
          {
            tag: "ALTER TABLE",
            sql: "ALTER TABLE public.articles ADD COLUMN slug text",
          },
        ]),
      ]);

      expect(detail).toContain(MARKERS.lockTable);
      expect(detail).toContain(MARKERS.schemaChange);
      expect(detail).not.toContain(MARKERS.exclusive);
      expect(detail).not.toContain(FALLBACK);
    });

    it("merges the statements of every failing trial", () => {
      const detail = blockingDetail([
        {
          ...blockingLockTrial([
            {
              tag: "LOCK TABLE",
              sql: "LOCK TABLE public.articles IN ACCESS EXCLUSIVE MODE",
            },
          ]),
          id: "crash@3",
        },
        {
          ...blockingLockTrial([
            { tag: "TRUNCATE", sql: "TRUNCATE public.articles" },
          ]),
          id: "crash@5",
        },
      ]);

      expect(detail).toContain(MARKERS.lockTable);
      expect(detail).toContain(MARKERS.exclusive);
      expect(detail).not.toContain(MARKERS.schemaChange);
      expect(detail).not.toContain(FALLBACK);
    });

    it("ignores blocking locks on trials that failed for another reason", () => {
      const detail = blockingDetail([
        {
          ...blockingLockTrial([
            {
              tag: "LOCK TABLE",
              sql: "LOCK TABLE public.articles IN ACCESS EXCLUSIVE MODE",
            },
          ]),
          id: "crash@3",
        },
        {
          ...blockingLockTrial([
            { tag: "TRUNCATE", sql: "TRUNCATE public.articles" },
          ]),
          id: "crash@5",
          failures: [{ check: "state", message: "differs" }],
        },
      ]);

      expectOnly(detail, "lockTable");
    });

    it("falls back to the general advice when the statements are unknown", () => {
      const detail = blockingDetail([
        trial({
          passed: false,
          failures: [
            {
              check: "limit",
              message: "took locks that block application reads or writes",
            },
          ],
        }),
      ]);

      expect(detail).toContain(FALLBACK);
      expect(detail).not.toContain(MARKERS.lockTable);
      expect(detail).not.toContain(MARKERS.exclusive);
    });
  });
});
