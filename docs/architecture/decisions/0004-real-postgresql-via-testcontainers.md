# ADR 0004: `pg` driver and real PostgreSQL tests via Testcontainers

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

BackfillLab's value is observing what a backfill actually does to a
PostgreSQL database: locks, transactions, concurrent writes, constraint
violations. Mocks and emulators cannot reproduce that behavior. Tests must
run identically on laptops and CI, and must never leave stray containers or
touch a non-test database.

## Decision

- Use **`pg` (node-postgres)** directly as the PostgreSQL driver. It is
  currently a development dependency used by tests; it moves to
  `dependencies` when the first runtime module imports it.
- Use **`@testcontainers/postgresql`** to run a real PostgreSQL server in
  Docker for integration tests.
- Start **one container per test run** in a Vitest `globalSetup` for the
  `integration` project and share its admin URI with workers through
  `provide`/`inject`.
- Give **each test its own database** via `createTestDatabase()`: a random
  `bfl_test_<hex>` name, created on demand, with tracked clients closed and
  the database force-dropped when the test finishes. The drop refuses any
  name that does not match the generated pattern.
- Pin the image to a minor release (`postgres:18.7-alpine`, in
  `test/support/postgres-image.ts`). PostgreSQL 18 was chosen over the newly
  released 19.0 because it has a year of patch releases and matches what
  most teams run in production today.
- Rely on Testcontainers' Ryuk reaper to remove containers if the test
  process dies before teardown.

## Consequences

- Integration tests need a Docker-compatible runtime and network access the
  first time the image is pulled. Unit tests stay Docker-free.
- Per-test databases give strong isolation at a cost of tens of
  milliseconds per test, much cheaper than a container per test file.
- Tests can only reach the container this run provisioned: the admin URI
  never comes from environment variables or user configuration.
- Supporting several PostgreSQL versions later means parameterizing
  `POSTGRES_IMAGE` and adding a CI matrix; nothing else changes.

## Alternatives considered

- **An ORM or query builder (Prisma, Drizzle, Kysely, Knex):** BackfillLab
  must run _users'_ SQL and observe raw PostgreSQL behavior; an abstraction
  layer would hide exactly what we need to see, and Prisma adds a code
  generation step and engine binaries.
- **`postgres` (porsager/postgres) driver:** good, but `pg` is what most
  user backfill scripts already use, which matters for compatibility.
- **pg-mem, PGlite or SQLite:** not real PostgreSQL; locking, concurrency
  and many SQL features behave differently or are missing.
- **docker compose with a long-lived local database:** shared mutable state
  between runs, manual lifecycle, and an easy path to pointing tests at the
  wrong database.
- **A container per test file:** simpler, but startup cost multiplies with
  the number of test files.
