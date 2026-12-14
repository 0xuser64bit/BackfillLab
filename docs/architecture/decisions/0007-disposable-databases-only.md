# ADR 0007: Operate only on provisioned disposable databases

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

BackfillLab deliberately runs destructive and failure-inducing operations:
bulk rewrites, killed connections, interrupted transactions, dropped
databases. Pointed at a real database, any of these could cause an outage
or data loss. A mistyped connection string or an inherited `DATABASE_URL`
must never be enough to cause harm.

## Decision

- BackfillLab only operates on databases it provisioned itself for the
  current run (today: the Testcontainers container and `bfl_test_*`
  databases in tests; later: the product's own disposable database module).
- Code never accepts an arbitrary connection string as a target for
  destructive work, and never reads one from the environment by default.
- Destructive helpers check that their target is one they created (for
  example `createTestDatabase()` refuses to drop a name outside the
  generated `bfl_test_<hex>` pattern) and fail closed.
- Tests and fixtures use synthetic data only; production credentials and
  customer data never enter the repository, test runs or logs.
- If the product ever needs a user-supplied database (for example a CI
  service container), it must be opted into explicitly, verified as
  disposable by a dedicated guard, and recorded in a new ADR first.

## Consequences

- Some workflows ("just run it against my staging DB") are intentionally
  unsupported.
- Every new database-touching feature needs a test proving it refuses
  targets it did not provision.

## Alternatives considered

- **Trust the user's connection string, add a confirmation prompt:**
  prompts are skipped in CI and habitually confirmed by humans.
- **Name-based heuristics (refuse anything containing "prod"):** easy to
  bypass by accident; useful only as an extra layer, never as the guard.
