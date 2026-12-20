import { relative, sep } from "node:path";
import type { ScenarioResult, TrialResult } from "../engine/result.ts";
import { describeCommandResult } from "../runner/process.ts";
import type { TableComparison } from "../verification/compare.ts";
import type { InvariantResult } from "../verification/invariants.ts";
import type { Exclusion } from "../verification/snapshot.ts";
import { hintsFor } from "./hints.ts";

/**
 * The machine-readable result of a run. `schemaVersion` changes only when a
 * field is removed or changes meaning; new fields may appear at any time.
 */
export interface RunReport {
  readonly schemaVersion: 1;
  readonly tool: { readonly name: "backfilllab"; readonly version: string };
  readonly startedAt: string;
  readonly durationMs: number;
  readonly seed: number;
  readonly postgres: readonly {
    readonly image: string;
    readonly version: string;
  }[];
  readonly passed: boolean;
  readonly summary: {
    readonly scenarios: number;
    readonly passed: number;
    readonly failed: number;
    /** Scenarios that could not be tested (for example, setup failed). */
    readonly errored: number;
    readonly trials: number;
    readonly failedTrials: number;
    /** Fault trials whose fault was never reached: neither passed nor failed. */
    readonly notReachedTrials: number;
  };
  readonly scenarios: readonly ScenarioReport[];
}

export interface ScenarioReport {
  readonly name: string;
  readonly description?: string;
  /** Relative to the directory BackfillLab ran in, with `/` separators. */
  readonly file: string;
  readonly passed: boolean;
  readonly error?: { readonly code: string; readonly message: string };
  readonly durationMs: number;
  /** A command that reruns this scenario exactly. */
  readonly reproduce: string;
  readonly comparison?: {
    readonly tables: readonly {
      readonly name: string;
      readonly columns: readonly string[];
    }[];
    readonly exclusions: readonly Exclusion[];
  };
  readonly trials: readonly TrialReport[];
  readonly notes: readonly string[];
  /** Deterministic guidance derived from the failures; never affects the verdict. */
  readonly hints: readonly Hint[];
}

/**
 * `not-reached`: a fault trial whose run of the backfill made fewer commits
 * than the clean run, so its fault never struck. It says nothing about that
 * commit: it neither passes nor fails (ADR 0012).
 */
export type TrialStatus = "passed" | "failed" | "not-reached";

export interface TrialReport {
  readonly id: string;
  readonly kind: TrialResult["kind"];
  readonly fault?: TrialResult["fault"];
  readonly status: TrialStatus;
  /** No check failed: true for `passed` and `not-reached`. */
  readonly passed: boolean;
  readonly failures: TrialResult["failures"];
  readonly reproduce: string;
  readonly execution: {
    readonly outcome: TrialResult["execution"]["outcome"];
    readonly commits: number;
    /** Rows written: exact when `uncountedCommits` is 0, else a lower bound. */
    readonly rowsWritten: number;
    /** Most rows one commit wrote: exact when `uncountedCommits` is 0, else a lower bound. */
    readonly largestCommit: number;
    /** Commits whose row count PostgreSQL does not fully report. */
    readonly uncountedCommits: number;
    readonly durationMs: number;
    readonly attempts: readonly AttemptReport[];
  };
  readonly state?: {
    readonly matches: boolean;
    /** Only tables that are not the same as in the clean run. */
    readonly tables: readonly TableComparison[];
  };
  readonly stateSkipped?: string;
  readonly invariants: readonly InvariantResult[];
  readonly observations: TrialResult["observations"];
}

export interface AttemptReport {
  readonly attempt: number;
  /** For example `exit 0`, `killed`, `timed out`. */
  readonly ended: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly durationMs: number;
  readonly commits: number;
  /** The fault struck during this attempt. */
  readonly struck: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface Hint {
  readonly title: string;
  readonly detail: string;
  /** Trials that led to the hint. */
  readonly trials: readonly string[];
}

export interface ReportInput {
  readonly results: readonly ScenarioResult[];
  readonly version: string;
  readonly seed: number;
  readonly startedAt: Date;
  readonly durationMs: number;
  readonly postgres: readonly {
    readonly image: string;
    readonly version: string;
  }[];
  /** Directory that relative paths and reproduce commands are based on. */
  readonly cwd: string;
}

/** Output kept per stream and attempt in reports. */
const OUTPUT_TAIL = 4_000;
/** Longest fault trigger shown in reports; SQL can be arbitrarily long. */
const TRIGGER_SHOWN = 200;

function reportFault(
  fault: NonNullable<TrialResult["fault"]>,
): TrialReport["fault"] {
  if (fault.trigger === undefined) {
    return fault;
  }
  const normalized = fault.trigger.replace(/\s+/g, " ").trim();
  const trigger =
    normalized.length > TRIGGER_SHOWN
      ? `${normalized.slice(0, TRIGGER_SHOWN - 1)}…`
      : normalized;
  return { ...fault, trigger };
}

export function buildReport(input: ReportInput): RunReport {
  const scenarios = input.results.map((result) =>
    scenarioReport(result, input),
  );
  const trials = scenarios.flatMap((scenario) => scenario.trials);
  return {
    schemaVersion: 1,
    tool: { name: "backfilllab", version: input.version },
    startedAt: input.startedAt.toISOString(),
    durationMs: input.durationMs,
    seed: input.seed,
    postgres: input.postgres,
    passed: scenarios.every((scenario) => scenario.passed),
    summary: {
      scenarios: scenarios.length,
      passed: scenarios.filter((scenario) => scenario.passed).length,
      failed: scenarios.filter(
        (scenario) => !scenario.passed && scenario.error === undefined,
      ).length,
      errored: scenarios.filter((scenario) => scenario.error !== undefined)
        .length,
      trials: trials.length,
      failedTrials: trials.filter((trial) => trial.status === "failed").length,
      notReachedTrials: trials.filter((trial) => trial.status === "not-reached")
        .length,
    },
    scenarios,
  };
}

function scenarioReport(
  result: ScenarioResult,
  input: ReportInput,
): ScenarioReport {
  const file = displayPath(input.cwd, result.file);
  const reproduce = `backfilllab run ${quote(file)} --seed ${result.seed}`;
  return {
    name: result.name,
    ...(result.description === undefined
      ? {}
      : { description: result.description }),
    file,
    passed: result.passed,
    ...(result.error === undefined ? {} : { error: result.error }),
    durationMs: result.durationMs,
    reproduce,
    ...(result.comparison === undefined
      ? {}
      : {
          comparison: {
            tables: result.comparison.tables.map((table) => ({
              name: table.name,
              columns: table.comparedColumns,
            })),
            exclusions: result.comparison.exclusions,
          },
        }),
    trials: result.trials.map((trial) => ({
      id: trial.id,
      kind: trial.kind,
      ...(trial.fault === undefined ? {} : { fault: reportFault(trial.fault) }),
      status: trialStatus(trial),
      passed: trial.passed,
      failures: trial.failures,
      reproduce: `${reproduce} --trial ${quote(trial.id)}`,
      execution: {
        outcome: trial.execution.outcome,
        commits: trial.execution.commits,
        rowsWritten: trial.execution.rowsWritten,
        largestCommit: trial.execution.largestCommit,
        uncountedCommits: trial.execution.uncountedCommits,
        durationMs: trial.execution.durationMs,
        attempts: trial.execution.attempts.map((attempt) => ({
          attempt: attempt.attempt,
          ended: describeCommandResult(attempt.result),
          exitCode: attempt.result.exitCode,
          signal: attempt.result.signal,
          durationMs: attempt.result.durationMs,
          commits: attempt.commits,
          struck: attempt.struck,
          stdout: tail(attempt.result.stdout),
          stderr: tail(attempt.result.stderr),
        })),
      },
      ...(trial.state === undefined
        ? {}
        : {
            state: {
              matches: trial.state.matches,
              tables: trial.state.tables.filter(
                (table) => table.status !== "same",
              ),
            },
          }),
      ...(trial.stateSkipped === undefined
        ? {}
        : { stateSkipped: trial.stateSkipped }),
      invariants: trial.invariants,
      observations: trial.observations,
    })),
    notes: result.notes,
    hints: hintsFor(result),
  };
}

function trialStatus(trial: TrialResult): TrialStatus {
  if (!trial.passed) {
    return "failed";
  }
  return trial.fault !== undefined && !trial.fault.struck
    ? "not-reached"
    : "passed";
}

/** A path relative to `cwd` when it is inside it, with `/` separators. */
export function displayPath(cwd: string, file: string): string {
  const path = relative(cwd, file);
  const shown = path.startsWith("..") || path === "" ? file : path;
  return shown.split(sep).join("/");
}

function quote(argument: string): string {
  return /^[\w./@:+-]+$/.test(argument)
    ? argument
    : `'${argument.replaceAll("'", "'\\''")}'`;
}

function tail(text: string): string {
  return text.length <= OUTPUT_TAIL ? text : `…${text.slice(-OUTPUT_TAIL)}`;
}
