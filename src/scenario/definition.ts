/**
 * Where a fault strikes, relative to the commit it targets (ADR 0012,
 * ADR 0017):
 *
 * - `crash`: the commit is durable, then the backfill process is killed
 *   before it learns the commit succeeded.
 * - `ambiguous-commit`: the commit is durable, then every connection drops
 *   before the client hears back. The process survives and sees an error
 *   for a COMMIT that actually succeeded.
 * - `connection-loss`: every connection drops just before the statement
 *   that would make the commit durable reaches the server, so the
 *   transaction rolls back. The process survives and sees an error.
 * - `statement-timeout`: the transaction's first write statement fails
 *   with SQLSTATE 57014 (`statement_timeout`), as PostgreSQL does when a
 *   statement runs too long; the transaction rolls back.
 * - `lock-timeout`: the transaction's first write statement fails with
 *   SQLSTATE 55P03 (`lock_not_available`), as PostgreSQL does when
 *   `lock_timeout` expires; the transaction rolls back.
 */
export const FAULT_KINDS = [
  "crash",
  "ambiguous-commit",
  "connection-loss",
  "statement-timeout",
  "lock-timeout",
] as const;

export type FaultKind = (typeof FAULT_KINDS)[number];

/**
 * True for the fault kinds that make a statement fail with a PostgreSQL
 * error while leaving the connection alive, rather than severing it.
 */
export function isStatementFaultKind(
  kind: FaultKind,
): kind is "statement-timeout" | "lock-timeout" {
  return kind === "statement-timeout" || kind === "lock-timeout";
}

/**
 * One step that prepares the database before the backfill runs:
 *
 * - a string: path to a `.sql` file, relative to the scenario file;
 * - `{ sql }`: inline SQL;
 * - `{ file }`: path to a `.sql` file, relative to the scenario file;
 * - `{ command }`: a command (for example your migration tool) that runs
 *   with `DATABASE_URL` and the libpq `PG*` variables set.
 */
export type SetupStep =
  | string
  | { readonly sql: string }
  | { readonly file: string }
  | {
      readonly command: string | readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    };

/** A deterministic check of the database state after the backfill. */
export type InvariantDefinition = {
  /** Shown in reports. */
  readonly name: string;
  /** Skip this check in concurrent-write trials (where the workload changes data). */
  readonly skipUnderConcurrentWrites?: boolean;
} & (
  | {
      /** A query returning offending rows. Passes when it returns none. */
      readonly violations: string;
    }
  | {
      /** A query returning one row with one boolean column. Passes when true. */
      readonly assert: string;
    }
  | {
      /**
       * A query whose result must be the same before and after the
       * backfill, for example `SELECT count(*), sum(amount) FROM orders`.
       * Never checked in concurrent-write trials.
       */
      readonly preserved: string;
    }
);

export interface WorkloadStatement {
  readonly sql: string;
  /** Relative frequency; defaults to 1. */
  readonly weight?: number;
}

/**
 * Describes everything needed to test one backfill reproducibly: the
 * database it starts from, the command to run, how to interrupt it and what
 * must be true afterwards.
 */
export interface ScenarioDefinition {
  /** Name shown in reports; defaults to the file name. */
  readonly name?: string;
  readonly description?: string;
  /** Creates the schema. Runs as the unprivileged role that owns the database. */
  readonly schema: SetupStep | readonly SetupStep[];
  /**
   * Fills the database. Schema and seed SQL steps run in one session, after
   * `setseed()` with the run's seed, so `random()` is reproducible; commands
   * get the seed as `BACKFILLLAB_SEED`.
   */
  readonly seed?: SetupStep | readonly SetupStep[];
  readonly backfill: {
    /** The command to test, for example `["node", "backfill.ts"]`. No shell is used. */
    readonly command: string | readonly string[];
    /** Working directory, relative to the scenario file. Defaults to its directory. */
    readonly cwd?: string;
    /** Extra environment variables for the backfill. */
    readonly env?: Readonly<Record<string, string>>;
    /** Names of variables to pass through from your shell (none by default). */
    readonly inheritEnv?: readonly string[];
    /** Maximum duration of one run of the command. Defaults to 60 seconds. */
    readonly timeoutMs?: number;
  };
  /** Deterministic checks of the final state, evaluated after every trial. */
  readonly invariants?: readonly InvariantDefinition[];
  readonly faults?: {
    /** How many fault trials to run. Defaults to 8; 0 disables them. */
    readonly trials?: number;
    /** Which kinds of faults to inject. Defaults to all of them. */
    readonly kinds?: readonly FaultKind[];
    /** How many times an interrupted backfill is restarted. Defaults to 3. */
    readonly maxRestarts?: number;
  };
  /** Run the finished backfill a second time and require no further change. Defaults to true. */
  readonly rerun?: boolean;
  /** Application traffic to run concurrently with the backfill in an extra trial. */
  readonly concurrentWrites?: {
    readonly statements: readonly (string | WorkloadStatement)[];
    /** Concurrent connections. Defaults to 2. */
    readonly workers?: number;
    /** Pause between statements of one worker. Defaults to 5 ms. */
    readonly pauseMs?: number;
  };
  /** How final states are compared with the clean run's. */
  readonly compare?: {
    /** Tables never compared, as `table` or `schema.table`. */
    readonly ignoreTables?: readonly string[];
    /** Columns never compared, by table (`table` or `schema.table`). */
    readonly ignoreColumns?: Readonly<Record<string, readonly string[]>>;
  };
  /** Limits on how the backfill may use the database. */
  readonly limits?: {
    /** Most rows one transaction may write. */
    readonly maxRowsPerCommit?: number;
    /** Longest one transaction may stay open, from its first message to commit. */
    readonly maxTransactionDurationMs?: number;
    /** Fail when the backfill takes table locks that block reads or writes. */
    readonly forbidBlockingLocks?: boolean;
  };
  readonly postgres?: {
    /** Docker image of the disposable server. Defaults to `postgres:18.7-alpine`. */
    readonly image?: string;
  };
}

/**
 * Declares a scenario. It returns its argument unchanged and exists for
 * editor completion and type checking:
 *
 * ```ts
 * import { defineScenario } from "backfilllab";
 *
 * export default defineScenario({
 *   schema: "schema.sql",
 *   backfill: { command: "node backfill.ts" },
 * });
 * ```
 */
export function defineScenario<const T extends ScenarioDefinition>(
  scenario: T,
): T {
  return scenario;
}
