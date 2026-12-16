import type { FaultKind } from "./definition.ts";

/** A setup step ready to run: SQL text, or a command. */
export type PreparedStep =
  | {
      readonly kind: "sql";
      readonly sql: string;
      /** Where the SQL came from: a file path relative to the scenario, or `inline SQL`. */
      readonly source: string;
    }
  | {
      readonly kind: "command";
      readonly command: readonly [string, ...string[]];
      readonly env: Readonly<Record<string, string>>;
      readonly source: string;
    };

export type InvariantKind = "violations" | "assert" | "preserved";

export interface Invariant {
  readonly name: string;
  readonly kind: InvariantKind;
  readonly sql: string;
  readonly skipUnderConcurrentWrites: boolean;
}

export interface WorkloadSettings {
  readonly statements: readonly {
    readonly sql: string;
    readonly weight: number;
  }[];
  readonly workers: number;
  readonly pauseMs: number;
}

/** A validated scenario with every default applied and every file read. */
export interface Scenario {
  readonly name: string;
  readonly description: string | undefined;
  /** Absolute path of the scenario file. */
  readonly file: string;
  /** Absolute path of the directory relative paths resolve against. */
  readonly directory: string;
  readonly schema: readonly PreparedStep[];
  readonly seed: readonly PreparedStep[];
  readonly backfill: {
    readonly command: readonly [string, ...string[]];
    /** Absolute working directory. */
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly inheritEnv: readonly string[];
    readonly timeoutMs: number;
  };
  readonly invariants: readonly Invariant[];
  readonly faults: {
    readonly trials: number;
    readonly kinds: readonly FaultKind[];
    readonly maxRestarts: number;
  };
  readonly rerun: boolean;
  readonly concurrentWrites: WorkloadSettings | undefined;
  readonly compare: {
    /** Qualified as `schema.table`. */
    readonly ignoreTables: readonly string[];
    /** Keyed by qualified table name. */
    readonly ignoreColumns: Readonly<Record<string, readonly string[]>>;
  };
  readonly limits: {
    readonly maxRowsPerCommit: number | undefined;
    readonly maxTransactionDurationMs: number | undefined;
    readonly forbidBlockingLocks: boolean;
  };
  readonly postgres: { readonly image: string };
}

/**
 * Variables BackfillLab sets for every backfill process. Scenarios may not
 * set or inherit them: they always point at the disposable database.
 */
export const RESERVED_VARIABLE =
  /^(DATABASE_URL|PG[A-Z]+|BACKFILLLAB(_[A-Z]+)?)$/;

/** Qualifies a table name with `public` when it has no schema. */
export function qualifyTableName(name: string): string {
  return name.includes(".") ? name : `public.${name}`;
}
