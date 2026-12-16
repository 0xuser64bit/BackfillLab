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
   a database that is then frozen. Every later run starts from a copy, so
   each trial starts from exactly the same data.
3. **Clean run and calibration.** The backfill runs twice without faults.
   The first result is what every trial must match. Columns that differ
   between the two (timestamps, random values) are excluded from
   comparison, and the report lists them. If the two clean runs disagree in
   a way that cannot be excluded, or the clean run already breaks an
   invariant, the scenario fails without running any trial.
4. **Trials.** Each trial copies the template and runs the backfill through
   a proxy that speaks the PostgreSQL wire protocol. The proxy numbers the
   backfill's write commits, so a fault can strike at an exact commit:
   - `crash`: after commit *n* is durable, SIGKILL the process;
   - `ambiguous-commit`: after commit *n* is durable, drop every connection
     before the client hears back;
   - `connection-loss`: drop every connection just before commit *n*;
   - `statement-timeout` / `lock-timeout`: make the transaction's first write
     statement fail with PostgreSQL's own timeout error (SQLSTATE 57014 or
     55P03) while the connection stays open.

   After a fault the backfill is restarted, up to `maxRestarts` times. A
   `rerun` trial runs it again on the finished result; a `concurrent` trial
   runs application statements alongside it and fails if any of them error,
   because an application statement that a lock timeout or conflict breaks
   is as much a production failure as a wrong final row
   ([ADR 0012](../architecture/decisions/0012-unmodified-scripts-behind-a-fault-injecting-proxy.md),
   [ADR 0015](../architecture/decisions/0015-seeded-trial-plans-and-run-orchestration.md)).
5. **Verification.** Each trial's final state is compared with the clean
   run's, table by table: row counts and digests first, then the differing
   rows themselves, each classified as missing, extra, changed differently,
   or not applied (still holding its original value). Invariants run in a
   read-only transaction. Limits check rows per commit, transaction duration
   and blocking locks
   ([ADR 0008](../architecture/decisions/0008-deterministic-verification-is-authoritative.md),
   [ADR 0014](../architecture/decisions/0014-differential-verification-with-calibration.md)).
6. **Report.** One report model, rendered for the terminal, JSON, HTML,
   JUnit XML and Markdown. "Likely causes" are rules matched against the
   kinds of differences found; they never change a verdict.
7. **Cleanup.** Every database and the container are removed, also after
   a failure or Ctrl+C.

## Seeds and reproducibility

The seed (printed in every report, or set with `--seed`) drives the seed
data's `random()` and the choice of fault positions. The same scenario,
seed and trial id give the same data and the same fault at the same commit.
The backfill itself may still be nondeterministic (for example, if it
depends on timing or on unordered queries); BackfillLab reports what
happened in that run.

## What a pass means

A passing scenario means that, for the faults tried, the backfill reached
the same final state as an uninterrupted run, kept every invariant, and
stayed within its limits. It does not prove the backfill correct for every
possible interruption: raise `faults.trials`, or use `--exhaustive`, to
try more positions.

## Limitations

- **Only observed writes can be interrupted.** Faults strike at commits
  that write rows the proxy sees (by command tag). Writes made inside a
  function called with `SELECT` are invisible to it; if a backfill changes
  data without any visible write, the run fails with
  `SCENARIO_WRITES_NOT_SEEN` rather than passing vacuously.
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
- **Small data.** Each trial copies the template with `CREATE DATABASE …
  TEMPLATE`, which is fast for thousands of rows and slow for millions.
- **Docker is required.** There is no mode that uses an existing server,
  by design.
