import type { ScenarioResult, TrialResult } from "../engine/result.ts";
import type { Hint } from "./report.ts";

const BLOCKING_LOCK_ADVICE =
  "The backfill took locks that block reads or writes on whole tables. Use CREATE INDEX CONCURRENTLY, add constraints as NOT VALID and VALIDATE them separately, and keep schema changes out of the backfill.";

const SCHEMA_CHANGE_TAGS = new Set([
  "ALTER TABLE",
  "CREATE INDEX",
  "DROP INDEX",
  "REINDEX",
  "REFRESH MATERIALIZED VIEW",
]);

const DESTRUCTIVE_TAGS = new Set([
  "TRUNCATE",
  "DROP TABLE",
  "CLUSTER",
  "VACUUM",
]);

/** Advice for a blocking-lock failure, based on the statements it reported. */
function blockingLockAdvice(trials: readonly TrialResult[]): string {
  const tags = new Set(
    trials.flatMap((trial) =>
      trial.observations.blockingLocks.map((lock) => lock.tag),
    ),
  );
  const parts: string[] = [];
  if (tags.has("LOCK TABLE")) {
    parts.push(
      "The backfill locked a table with LOCK TABLE for the whole transaction. Drop the lock and update in small keyset batches whose row locks are brief, and make each batch idempotent instead of preventing concurrent changes.",
    );
  }
  if ([...tags].some((tag) => SCHEMA_CHANGE_TAGS.has(tag))) {
    parts.push(
      "Use CREATE INDEX CONCURRENTLY, add constraints as NOT VALID and VALIDATE them separately, and keep schema changes out of the backfill.",
    );
  }
  if ([...tags].some((tag) => DESTRUCTIVE_TAGS.has(tag))) {
    parts.push(
      "TRUNCATE, DROP TABLE, CLUSTER and VACUUM FULL hold an exclusive lock for the whole operation: run them in a maintenance window, or rebuild into a new table and swap it in with a short lock.",
    );
  }
  return parts.length === 0 ? BLOCKING_LOCK_ADVICE : parts.join(" ");
}

/**
 * Turns failures into likely causes and fixes, by fixed rules. Hints are
 * guidance only: they never change a verdict (ADR 0008).
 */
export function hintsFor(result: ScenarioResult): Hint[] {
  const failed = result.trials.filter((trial) => !trial.passed);
  if (failed.length === 0) {
    return [];
  }
  const hints: Hint[] = [];
  const add = (
    trials: readonly TrialResult[],
    title: string,
    detail: string,
  ): void => {
    if (trials.length > 0) {
      hints.push({ title, detail, trials: trials.map((trial) => trial.id) });
    }
  };

  const clean = failed.filter((trial) => trial.kind === "clean");
  const faults = failed.filter((trial) => trial.kind === "fault");
  const interrupted = (kind: string) =>
    faults.filter((trial) => trial.fault?.kind === kind);
  const totals = (trial: TrialResult) => {
    let diverged = 0;
    let notApplied = 0;
    let lost = 0;
    let added = 0;
    for (const table of trial.state?.tables ?? []) {
      const difference = table.difference;
      if (difference !== undefined) {
        notApplied += difference.notApplied;
        diverged += difference.changed - difference.notApplied;
        lost += difference.missing;
        added += difference.extra;
      }
    }
    return { diverged, notApplied, lost, added };
  };

  add(
    clean.filter((trial) =>
      trial.failures.some((failure) => failure.check === "execution"),
    ),
    "The backfill fails without any fault",
    "The clean run did not complete, so nothing else could be tested. Run the command yourself against a copy of the seed data and read its error output in the report.",
  );
  add(
    clean.filter((trial) =>
      trial.failures.some((failure) => failure.check === "invariant"),
    ),
    "Wrong even without interruptions",
    "The clean run itself breaks an invariant, so the logic is wrong, not just its recovery. A common cause is paging with OFFSET over rows the backfill changes, which skips rows as earlier pages stop matching: page by key instead (WHERE id > $last ORDER BY id LIMIT n).",
  );
  add(
    faults.filter((trial) => totals(trial).diverged > 0),
    "Work is applied twice after a restart",
    "Rows hold values that neither the clean run nor the original data had: after an interruption, the backfill redid work that had already committed. Save progress in the same transaction as each batch, or make each change conditional so applying it again does nothing (for example UPDATE ... WHERE price_cents IS NULL).",
  );
  add(
    faults.filter((trial) => totals(trial).notApplied > 0),
    "Work is skipped after an interruption",
    "Rows still hold their original values: the backfill recorded progress past a batch that never committed, or did not retry a failed batch. Save progress in the same transaction as the batch it describes, and derive what is left from the data itself where you can.",
  );
  add(
    faults.filter((trial) => {
      const { lost, added } = totals(trial);
      return lost > 0 || added > 0;
    }),
    "Rows are lost or duplicated after an interruption",
    "The final row set differs from the clean run's. Inserts that run again after a restart need a unique key and ON CONFLICT DO NOTHING (or a check that the row exists); deletes need a stable, key-based selection.",
  );
  add(
    interrupted("ambiguous-commit"),
    "A COMMIT that reported an error had succeeded",
    "When the connection drops during COMMIT, the client cannot know whether the transaction committed. Retrying the batch must be safe in both cases: make the batch idempotent, or check whether its effect is already there before redoing it.",
  );
  add(
    failed.filter((trial) => {
      if (
        trial.kind !== "fault" ||
        trial.execution.outcome !== "completed" ||
        (trial.fault?.kind !== "statement-timeout" &&
          trial.fault?.kind !== "lock-timeout")
      ) {
        return false;
      }
      const last = trial.execution.attempts.at(-1);
      return last?.struck === true && last.result.exitCode === 0;
    }),
    "A failed statement was ignored",
    "The backfill kept running after a statement failed, so the rolled-back batch was never retried. Let batch errors propagate so the job runner restarts the backfill, or check that each batch actually applied before advancing progress.",
  );
  add(
    failed.filter(
      (trial) => trial.execution.outcome === "failed" && trial.kind === "fault",
    ),
    "It does not recover from interruptions",
    "The backfill kept failing after being restarted. It must be able to start again from any point: read its progress back, skip finished work, and tolerate objects a previous attempt already created (CREATE ... IF NOT EXISTS).",
  );
  add(
    failed.filter((trial) => trial.execution.outcome === "timed-out"),
    "It hangs",
    "An attempt ran past backfill.timeoutMs. After a dropped connection, a client without timeouts can wait forever: set connection, statement and lock timeouts, and exit with an error when the connection is lost so it can be restarted.",
  );
  add(
    failed.filter((trial) => trial.kind === "rerun"),
    "Running it again changes data",
    "A second run of the finished backfill changed the result. Select only rows that still need the change (for example WHERE new_column IS NULL), so a rerun, a retry or an overlapping deploy is harmless.",
  );
  add(
    failed.filter(
      (trial) =>
        trial.kind === "concurrent" &&
        trial.failures.some((failure) => failure.check === "invariant"),
    ),
    "It overwrites concurrent application writes",
    "With application traffic running, the result breaks an invariant. Reading rows, computing new values in the application and writing them back loses updates made in between: compute the value in the UPDATE itself, or lock the rows (SELECT ... FOR UPDATE) for the read-modify-write.",
  );
  add(
    failed.filter(
      (trial) =>
        trial.kind === "concurrent" &&
        trial.failures.some(
          (failure) =>
            failure.check === "execution" &&
            failure.message.startsWith("the application workload had"),
        ),
    ),
    "Application statements failed during the backfill",
    "While application traffic ran, statements failed. Lock timeouts, deadlocks and serialization failures mean the backfill holds locks too long or in an inconsistent order; constraint errors mean it conflicts with the shape the application writes. Keep batches small, set lock_timeout, and have the application write the same shape as the backfill.",
  );
  add(
    failed.filter((trial) =>
      trial.failures.some(
        (failure) =>
          failure.check === "limit" && failure.message.includes("rows"),
      ),
    ),
    "Batches are too large",
    "Large transactions hold row locks longer, bloat WAL and replicas lag behind. Lower the batch size until every commit stays under limits.maxRowsPerCommit.",
  );
  const blockingLockFailures = failed.filter((trial) =>
    trial.failures.some(
      (failure) =>
        failure.check === "limit" && failure.message.includes("locks"),
    ),
  );
  add(
    blockingLockFailures,
    "It blocks the application",
    blockingLockAdvice(blockingLockFailures),
  );
  add(
    failed.filter((trial) =>
      trial.failures.some(
        (failure) =>
          failure.check === "limit" &&
          failure.message.includes("ran longer than"),
      ),
    ),
    "Transactions stay open too long",
    "A long transaction holds its row locks for its whole duration, blocking application writes and lagging replicas. Keep each batch small and do slow work outside the transaction; set statement_timeout and lock_timeout in the backfill.",
  );
  return hints;
}
