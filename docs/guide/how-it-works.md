# How BackfillLab works

This page explains what a run does and what its verdicts can and cannot
tell you. The design decisions behind each step are recorded in the
[architecture decision records](../architecture/decisions/README.md).

## One run, step by step

```text
scenario ─► disposable PostgreSQL ─► template (schema + seed, frozen)
                                         │
              ┌──────────────────────────┼──────────────────────────┐
              ▼                          ▼                          ▼
         clean run                  calibration                trials (each on
     (expected state)            (second clean run)             its own copy)
              │                          │                          │
              └──────────► verification: compare with the clean run,
                           invariants, limits ─► report
```

1. **Server.** One PostgreSQL container per Docker image, started with
   Testcontainers and removed afterwards. BackfillLab creates an
   unprivileged role for the backfill and databases with generated names;
   it never connects to anything else
   ([ADR 0007](../architecture/decisions/0007-disposable-databases-only.md),
   [ADR 0011](../architecture/decisions/0011-runtime-disposable-postgresql.md)).
2. **Template.** The schema and seed steps run once, with `setseed()`, into
   a database that is then frozen. Every trial starts from a copy of it,
   except the `rerun` trial, which starts from the finished clean run, so
   seed data is identical in every trial.
3. **Clean run and calibration.** The backfill runs twice without faults.
   The first result is what the fault and rerun trials must match. Columns
   that differ between the two (timestamps, random values) are compared
   only as NULL or not NULL, or excluded when even that differs; a table
   whose rows or keys differ is excluded whole, and the report lists every
   exclusion. If either clean run fails to complete, or the clean run itself
   fails a check (it breaks an invariant or a limit), the scenario fails
   without running any trial.
4. **Trials.** Each fault or concurrent trial starts from a copy of the
   template and runs the backfill through a proxy that speaks the PostgreSQL
   wire protocol. The proxy numbers the backfill's write commits, so a fault
   can strike at an exact commit:
   - `crash`: after commit *n* is durable, SIGKILL the process;
   - `ambiguous-commit`: after commit *n* is durable, drop every connection
     before the client hears back;
   - `connection-loss`: drop every connection just before commit *n*;
   - `statement-timeout` / `lock-timeout`: make the transaction's first write
     statement fail with PostgreSQL's own timeout error (SQLSTATE 57014 or
     55P03) while the connection stays open.

   After a failed attempt in a fault trial, the backfill is restarted, up
   to `maxRestarts` times. A `rerun` trial runs it again on the finished
   result; a `concurrent` trial runs application statements alongside it
   and fails if any of them error, because an application statement that a
   lock timeout or conflict breaks is as much a production failure as a
   wrong final row
   ([ADR 0012](../architecture/decisions/0012-unmodified-scripts-behind-a-fault-injecting-proxy.md),
   [ADR 0015](../architecture/decisions/0015-seeded-trial-plans-and-run-orchestration.md)).
5. **Verification.** Each fault and rerun trial's final state is compared
   with the clean run's, table by table (the concurrent trial is not
   compared, because application writes change its data): row counts and
   digests first, then the differing rows themselves, each classified as
   missing, extra, changed differently, or not applied (still holding its
   original value). Invariants run in a read-only transaction. Limits check
   rows per commit, transaction duration and blocking locks
   ([ADR 0008](../architecture/decisions/0008-deterministic-verification-is-authoritative.md),
   [ADR 0014](../architecture/decisions/0014-differential-verification-with-calibration.md)).
6. **Report.** One report model, rendered for the terminal, JSON, HTML,
   JUnit XML and Markdown. "Likely causes" are rules matched against the
   kinds of differences found; they never change a verdict.
7. **Cleanup.** Every database and the container are removed, also after
   a failure or Ctrl+C.

## Seeds and reproducibility

The seed (set with `--seed`, and printed in the terminal, JSON, HTML and
Markdown reports) drives the seed data's `random()`, the choice of fault
positions and each concurrent worker's statements. The same scenario,
seed and trial id give the same data and the same fault at the same commit.
The backfill itself may still be nondeterministic (for example, if it
depends on timing or on unordered queries); BackfillLab reports what
happened in that run.

## What a pass means

A passing scenario means that, for the faults tried, the backfill reached
the same final state as an uninterrupted run, kept every invariant, stayed
within its limits and let every application statement succeed during the
concurrent trial. It does not prove the backfill correct for every
possible interruption: raise `faults.trials`, or use `--exhaustive`, to
try more positions.

## Limitations

- **Only observed writes can be interrupted.** Faults strike at commits
  that include a write statement the proxy sees (data changes, schema
  changes, or a data-modifying statement written as `SELECT`). Writes made
  inside a function called with `SELECT` are invisible to it; if a backfill
  changes data without any visible write, the run fails with
  `SCENARIO_WRITES_NOT_SEEN` rather than passing vacuously.
- **Some row counts are unknown.** Rows per commit come from PostgreSQL's
  command tags. A data-modifying CTE reports at most the rows of its final
  statement, and `TRUNCATE`, `CLUSTER`, `CALL`, `DO` and `REFRESH
  MATERIALIZED VIEW` report none, so a commit containing one has an unknown
  row count and its reported rows are a lower bound. `maxRowsPerCommit`
  fails such a commit when the lower bound is already over the limit and
  otherwise skips it rather than guessing; the report notes how many of the
  clean run's commits it could not check, and row totals that include a
  lower bound say "at least". `CREATE TABLE … AS`, `CREATE MATERIALIZED
  VIEW … AS` and `SELECT … INTO` report exactly the rows they insert. Rows
  written by triggers are never counted, and `ALTER TABLE … ALTER COLUMN …
  TYPE`, which rewrites a table, is counted as 0 rows like other `ALTER`.
- **Statement-error faults and named prepared statements.** They substitute
  the targeted simple query or unnamed extended-protocol statement. A named
  server-side prepared statement is left untouched, and its fault is
  reported as not reached.
- **One database per trial.** Backfills that span several databases or
  external systems (queues, caches, object storage) are tested only for
  their effect on the one database.
- **Role and database settings.** `ALTER DATABASE … SET` in a setup step
  is not copied to trial databases, and `ALTER ROLE … SET` changes the one
  role every trial shares. Apply session settings in the backfill's own
  session instead.
- **Small data.** Each trial starts from a copy made with `CREATE DATABASE
  … TEMPLATE`, which is fast for thousands of rows and slow for millions.
- **Docker is required.** There is no mode that uses an existing server,
  by design.
