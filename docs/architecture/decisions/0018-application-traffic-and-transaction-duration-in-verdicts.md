# ADR 0018: Application traffic errors and transaction duration belong in the verdict

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

Two production hazards were observed but not judged by earlier trials:

- A concurrent trial simulated application traffic but only failed when no
  workload statement completed. If the backfill held a lock long enough for
  application statements to hit the workload session's `lock_timeout`, or
  conflicted with the shape the application writes, the trial still passed
  as long as the final invariants happened to hold.
- `limits.maxRowsPerCommit` bounded batch size, and `forbidBlockingLocks`
  flagged known-blocking statement forms, but nothing failed a transaction
  that simply stayed open too long—holding row locks and delaying replicas
  even when every final value matched the clean run.

The product promise is that a passing run means the backfill is safe to run
in production while the application keeps using the database. Broken
application traffic and long-held transactions violate that promise even
when the final table contents are correct.

## Decision

- **Every failed workload statement fails the concurrent trial.** The proxy
  and workloads already record SQLSTATE and message; the trial now reports
  the number of failed statements and the first SQLSTATE/message, keeps the
  full distinct error list in observations, shows application errors in
  HTML and terminal failure details, and adds a rule-based hint. A workload
  that completes no statement keeps its more specific failure message. The
  workload session keeps `lock_timeout = '10s'` and `statement_timeout =
  '30s'` so blocked traffic fails rather than stalling the run.
- **New `limits.maxTransactionDurationMs`** fails a trial when any commit's
  transaction stayed open longer than the configured duration, using the
  duration the proxy measures from the transaction's first client message
  to the server's acknowledgement (including time spent in the client
  between statements, during which the server transaction and its locks
  stay open).
- **Concurrent workload choices are fully seeded.** Each worker derives its
  own statement sequence from the run seed before connecting, so the same
  seed runs the same statements on the same rows in every worker; only
  interleaving varies.

## Consequences

- A scenario whose workload statements are intentionally invalid now fails;
  write representative application statements that succeed, or keep them out
  of `concurrentWrites`.
- Long batches are caught by both row count and wall-clock duration limits,
  with a dedicated hint pointing at batch size and timeouts.
- Both checks are deterministic given the observed execution and preserve
  the rule that only deterministic checks decide pass/fail (ADR 0008).

## Alternatives considered

- **Fail the concurrent trial only on lock-timeout SQLSTATEs:** misses
  deadlocks, serialization failures, constraint conflicts and broken
  application statements that also make a run unsafe.
- **Estimate lock duration statically from statement text:** unreliable, and
  blind to how long the client keeps a transaction open between statements.
- **Warn about workload errors without failing the trial:** would let a
  backfill that blocks production pass CI; warnings are easy to ignore.
- **Change the workload timeouts to zero/fail-fast:** would flag harmless
  brief lock waits on busy machines instead of measuring real application
  failures.
