# Product brief

## Problem

A _backfill_ rewrites existing rows in a live PostgreSQL database, typically
in batches, to populate a new column, fix bad data or move data between
tables. Backfills fail in ways ordinary unit tests do not catch:

- the script crashes or is killed halfway, and the restart corrupts data or
  skips rows;
- a retried batch applies its change twice (the script is not idempotent);
- application traffic writes to the same rows while the backfill runs;
- long transactions or broad locks block production traffic;
- the result silently violates an invariant (orphaned rows, wrong totals,
  unexpected NULLs).

Teams usually test backfills against a handful of hand-written rows, or not
at all, and discover these problems in production.

## What BackfillLab does

BackfillLab is a local-first developer tool that runs a real backfill
script against disposable PostgreSQL databases and tells you,
deterministically, whether it is safe to interrupt and resume. It:

- executes the actual backfill command (TypeScript, or any language) with
  `DATABASE_URL` pointing at a disposable database;
- builds reproducible data from the scenario's schema and seed steps, with
  a seeded `random()`;
- injects crashes, ambiguous commits, connection loss and statement or lock
  timeouts at exact commit boundaries, then restarts the backfill;
- exercises reruns (idempotency) and concurrent application writes, failing
  the trial when application statements error;
- verifies every trial against a calibrated clean run, user invariants and
  limits (rows per commit, transaction duration, blocking locks);
- reports in the terminal, JSON, self-contained HTML, JUnit XML and
  Markdown, with a reproduce command for every trial;
- runs in CI, with exit codes and a GitHub job summary.

## Target users

- **Backend engineers** writing backfills in TypeScript against PostgreSQL
  who want confidence before running them in production.
- **Reviewers** of those backfills who want evidence instead of a promise.
- **Platform teams** who want a repeatable gate for data migrations in CI.

## Product principles

1. **Local-first.** Everything runs on a developer machine or CI runner with
   Docker. No hosted service, account or network dependency at run time.
2. **Real PostgreSQL.** Behavior is observed on a real server, not a mock or
   an emulator.
3. **Disposable databases only.** BackfillLab never operates on a database it
   did not provision (see [ADR 0007](../architecture/decisions/0007-disposable-databases-only.md)).
4. **Deterministic verdicts.** Pass/fail comes from deterministic assertions.
   Any AI-generated analysis is clearly labelled advice and never decides the
   outcome (see [ADR 0008](../architecture/decisions/0008-deterministic-verification-is-authoritative.md)).
5. **Your script, unmodified.** Users test the backfill code they will ship,
   not a rewritten copy.

## Boundaries and non-goals

- Not a migration framework and not a production backfill runner.
- Never connects to production databases or handles customer data.
- No web dashboard, hosted service, authentication or billing.
- Databases other than PostgreSQL are out of scope.

## Current status

Version 1.0.0: the `run`, `init` and `doctor` commands and every capability
above, with seven example backfills (each broken and fixed) in `examples/`.

## Next

- **Publishing:** an npm release, so `npx backfilllab` works without a
  clone.
- **Synthetic data helpers:** generators for realistic distributions
  (skew, NULL ratios, large text) beyond hand-written seed SQL.
- **Advice:** optional AI-written explanations of a failure, clearly
  labelled and never part of the verdict (ADR 0008).

## Decided questions

- **Script contract:** the backfill is an unmodified command that reads
  `DATABASE_URL`; BackfillLab observes and interrupts it through a
  PostgreSQL protocol proxy
  ([ADR 0012](../architecture/decisions/0012-unmodified-scripts-behind-a-fault-injecting-proxy.md)).
- **Scenario definition** and **schema setup:** TypeScript modules with SQL
  file, inline SQL or command setup steps
  ([ADR 0013](../architecture/decisions/0013-scenarios-are-typescript-modules.md)).
- **Report format:** terminal text, plus a versioned JSON report, a
  self-contained HTML report, JUnit XML and a Markdown summary, all rendered
  from one model
  ([ADR 0016](../architecture/decisions/0016-one-report-model-four-renderings.md)).
