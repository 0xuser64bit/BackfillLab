import type { AttemptRecord } from "../../src/engine/execute.ts";
import type { ScenarioResult, TrialResult } from "../../src/engine/result.ts";
import { buildReport, type RunReport } from "../../src/reporting/report.ts";
import type { CommandResult } from "../../src/runner/process.ts";
import type { FaultKind } from "../../src/scenario/definition.ts";
import type { TableComparison } from "../../src/verification/compare.ts";

/**
 * Builders for engine results, so reporting can be tested without running
 * anything. Defaults describe a passing trial of a five-commit backfill.
 */
export function attempt(
  overrides: Partial<Omit<AttemptRecord, "result">> & {
    readonly result?: Partial<CommandResult>;
  } = {},
): AttemptRecord {
  return {
    attempt: overrides.attempt ?? 1,
    commits: overrides.commits ?? 5,
    struck: overrides.struck ?? false,
    result: {
      exitCode: 0,
      signal: null,
      timedOut: false,
      killed: false,
      durationMs: 120,
      stdout: "",
      stderr: "",
      ...overrides.result,
    },
  };
}

type TrialOverrides = Partial<Omit<TrialResult, "execution">> & {
  readonly execution?: Partial<TrialResult["execution"]>;
};

export function trial(overrides: TrialOverrides = {}): TrialResult {
  const { execution, ...rest } = overrides;
  return {
    id: "clean",
    kind: "clean",
    passed: true,
    failures: [],
    invariants: [],
    observations: {
      connections: 1,
      statements: 12,
      errors: [],
      schemaChanges: [],
      blockingLocks: [],
      protocolErrors: 0,
    },
    ...rest,
    execution: {
      outcome: "completed",
      attempts: [attempt()],
      commits: 5,
      rowsWritten: 34,
      largestCommit: 11,
      uncountedCommits: 0,
      durationMs: 150,
      ...execution,
    },
  };
}

/**
 * A fault trial whose fault struck, after which the backfill restarted once
 * and recovered. Overriding `execution` replaces its two attempts.
 */
export function faultTrial(
  kind: FaultKind,
  commit: number,
  overrides: TrialOverrides = {},
): TrialResult {
  return trial({
    id: `${kind}@${commit}`,
    kind: "fault",
    fault: { kind, commit, struck: true, atMs: 40 },
    execution: {
      attempts: [
        attempt({
          struck: true,
          commits: commit,
          result: { exitCode: null, signal: "SIGKILL", killed: true },
        }),
        attempt({ attempt: 2, commits: 5 - commit }),
      ],
    },
    ...overrides,
  });
}

/** `public.products` with ten prices multiplied twice. */
export const DIVERGED_PRODUCTS: TableComparison = {
  table: "public.products",
  status: "different",
  difference: {
    table: "public.products",
    expectedRows: 30,
    actualRows: 30,
    missing: 0,
    extra: 0,
    changed: 10,
    notApplied: 0,
    missingColumns: [],
    samples: [
      {
        kind: "changed",
        key: "id=1",
        cause: "diverged",
        columns: [
          {
            column: "price",
            expected: "125.00",
            actual: "12500.00",
            original: "1.25",
          },
        ],
      },
    ],
  },
};

/** A crash between a batch and its checkpoint: the batch is applied twice. */
export function divergedTrial(): TrialResult {
  return faultTrial("crash", 3, {
    passed: false,
    failures: [
      {
        check: "state",
        message:
          "the final state differs from the clean run in 1 table (public.products)",
      },
    ],
    state: { matches: false, tables: [DIVERGED_PRODUCTS] },
  });
}

export function scenario(
  overrides: Partial<ScenarioResult> = {},
): ScenarioResult {
  const trials = overrides.trials ?? [trial(), faultTrial("crash", 3)];
  return {
    name: "prices",
    description: "Converts prices to cents.",
    file: "/work/backfills/prices.scenario.ts",
    seed: 42,
    passed: trials.every((candidate) => candidate.passed),
    durationMs: 2300,
    comparison: {
      tables: [
        {
          name: "public.products",
          schema: "public",
          table: "products",
          columns: ["id", "price", "updated_at"],
          types: ["integer", "numeric(12,2)", "timestamp with time zone"],
          primaryKey: ["id"],
          partitioned: false,
          comparedColumns: ["id", "price"],
          nullnessColumns: [],
        },
      ],
      exclusions: [],
      ignoredTables: [],
      unmatched: [],
    },
    notes: [],
    ...overrides,
    trials,
  };
}

/**
 * A fault trial aimed past the commits its run made (the clean run made
 * five): one attempt, nothing struck.
 */
export function notReachedTrial(
  kind: FaultKind = "crash",
  commit = 9,
): TrialResult {
  return trial({
    id: `${kind}@${commit}`,
    kind: "fault",
    fault: { kind, commit, struck: false },
  });
}

/** The report of a run of `results`, started in `/work` with seed 42. */
export function report(...results: ScenarioResult[]): RunReport {
  return buildReport({
    results,
    version: "1.2.3",
    seed: 42,
    startedAt: new Date("2026-12-15T10:00:00.000Z"),
    durationMs: 2500,
    postgres: [{ image: "postgres:18.7-alpine", version: "18.7" }],
    cwd: "/work",
  });
}

/** A scenario that could not be tested because its setup failed. */
export function erroredScenario(
  overrides: Partial<ScenarioResult> = {},
): ScenarioResult {
  const { comparison: _comparison, ...rest } = scenario({
    passed: false,
    error: {
      code: "SCENARIO_SETUP_FAILED",
      message: 'seed step seed.sql failed: relation "missing" does not exist',
    },
    trials: [],
  });
  return { ...rest, ...overrides };
}
