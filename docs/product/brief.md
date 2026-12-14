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

## What BackfillLab will do

BackfillLab is a local-first developer tool that runs a real TypeScript
backfill script against a disposable PostgreSQL database and tells you,
deterministically, whether it is safe. Eventually it will:

- execute actual TypeScript backfill scripts against disposable PostgreSQL
  databases;
- generate synthetic datasets of realistic shape and size;
- inject controlled failures and interruptions (crashes, timeouts, killed
  connections) at chosen points;
- exercise retries, idempotency and concurrent writes;
- verify database integrity with deterministic assertions;
- produce useful execution reports;
- run in CI pipelines.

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

Foundation only: project tooling, CLI skeleton (`--help`, `--version`), test
conventions and real-PostgreSQL integration-test infrastructure. None of the
capabilities above are implemented yet.

## Open questions for the first product milestones

These need a decision (and usually an ADR) before the related feature is
built:

- **Script contract:** how a backfill script is declared and invoked (default
  export? batch callback? CLI wrapper?) and how BackfillLab observes batches.
- **Scenario definition:** how a user describes schema, seed data, faults and
  expected invariants (TypeScript module vs. declarative file).
- **Schema setup:** how the user's schema reaches the disposable database
  (SQL files, existing migration tool, or a callback).
- **Report format:** human-readable terminal output first, plus a stable
  machine-readable format for CI.
