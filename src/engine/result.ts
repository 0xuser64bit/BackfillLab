import type { FaultKind } from "../scenario/definition.ts";
import type { StateComparison } from "../verification/compare.ts";
import type { InvariantResult } from "../verification/invariants.ts";
import type { ComparisonPlan } from "../verification/snapshot.ts";
import type { AttemptRecord, ExecutionOutcome } from "./execute.ts";
import type { WorkloadStatistics } from "./workload.ts";

export type TrialKind = "clean" | "fault" | "rerun" | "concurrent";

/** Which check a trial failed. */
export type CheckKind = "execution" | "state" | "invariant" | "limit";

export interface TrialFailure {
  readonly check: CheckKind;
  readonly message: string;
}

export interface TrialResult {
  /** `clean`, `rerun`, `concurrent`, or a fault such as `crash@3`. */
  readonly id: string;
  readonly kind: TrialKind;
  readonly fault?: {
    readonly kind: FaultKind;
    readonly commit: number;
    /** False when the backfill made fewer commits than targeted. */
    readonly struck: boolean;
    readonly atMs?: number;
    /** Normalized SQL of the statement the fault struck on, if any. */
    readonly trigger?: string;
  };
  readonly passed: boolean;
  readonly failures: readonly TrialFailure[];
  readonly execution: {
    readonly outcome: ExecutionOutcome;
    readonly attempts: readonly AttemptRecord[];
    readonly commits: number;
    /**
     * Rows written, as PostgreSQL reported them: exact when
     * `uncountedCommits` is 0, otherwise a lower bound.
     */
    readonly rowsWritten: number;
    /**
     * Most rows written by one commit: exact when `uncountedCommits` is 0,
     * otherwise a lower bound.
     */
    readonly largestCommit: number;
    /**
     * Commits with a write whose row count PostgreSQL does not fully report
     * (for example a data-modifying CTE); each adds only the rows reported.
     */
    readonly uncountedCommits: number;
    readonly durationMs: number;
  };
  /** Comparison with the clean run; undefined when not compared. */
  readonly state?: StateComparison;
  /** Why the state was not compared, when it was not. */
  readonly stateSkipped?: string;
  readonly invariants: readonly InvariantResult[];
  readonly observations: {
    readonly connections: number;
    readonly statements: number;
    readonly errors: readonly {
      readonly code: string;
      readonly message: string;
      readonly count: number;
    }[];
    readonly schemaChanges: readonly {
      readonly tag: string;
      readonly sql: string;
    }[];
    readonly blockingLocks: readonly {
      readonly tag: string;
      readonly sql: string;
    }[];
    readonly protocolErrors: number;
    readonly workload?: WorkloadStatistics;
  };
}

export interface ScenarioResult {
  readonly name: string;
  readonly description: string | undefined;
  /** Absolute path of the scenario file. */
  readonly file: string;
  readonly seed: number;
  readonly passed: boolean;
  /** Set when the scenario could not be tested at all (for example, setup failed). */
  readonly error?: { readonly code: string; readonly message: string };
  readonly durationMs: number;
  /** Tables and columns compared, and what was excluded. */
  readonly comparison?: ComparisonPlan;
  /** The clean run first, then every other trial in plan order. */
  readonly trials: readonly TrialResult[];
  /** Facts about the run that are not failures, for example skipped trials. */
  readonly notes: readonly string[];
}
