# ADR 0011: Provision disposable PostgreSQL at runtime with Testcontainers

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

ADR 0004 chose Testcontainers for BackfillLab's own integration tests. The
product itself now needs the same thing at runtime: every `backfilllab run`
must get a real PostgreSQL server it fully controls, many identical copies
of a seeded database (one per trial), and a guarantee that nothing outlives
the run, even when the CLI is killed. ADR 0007 requires that BackfillLab
only ever touches databases it provisioned.

## Decision

- `src/database/server.ts` starts **one container per CLI invocation** with
  `@testcontainers/postgresql` (moved to `dependencies`, together with
  `pg`). Testcontainers' reaper removes the container if the process dies.
- The default image is `postgres:18.7-alpine` (the version the test suite
  pins); scenarios may choose another image.
- The server runs with `fsync`, `synchronous_commit` and `full_page_writes`
  off. BackfillLab interrupts clients, never the server, so server crash
  safety is irrelevant and every trial gets faster.
- `src/database/manager.ts` is the only code that issues `CREATE DATABASE`
  or `DROP DATABASE`. It:
  - creates one **unprivileged application role** per run
    (`bfl_app_<hex>`, no superuser, no `CREATEDB`) that owns every managed
    database and every object the user's schema creates, so backfill scripts
    run with realistic privileges;
  - generates every database name (`bfl_<template|trial|reference>_<hex>`)
    and refuses, through `assertManagedDatabaseName`, any name outside that
    scheme or that it did not create in this run;
  - copies a seeded template with `CREATE DATABASE ... TEMPLATE`, serialized
    because PostgreSQL refuses to copy a template that is being accessed;
  - waits for interrupted backends to exit (terminating stragglers) before a
    resumed run starts, so a restart never races a rollback.
- Product code obtains a `PostgresServer` only from `startPostgresServer`.
  Tests wrap the integration test container in the same interface
  (`test/support/postgres-server.ts`).

## Consequences

- `backfilllab run` needs a Docker-compatible runtime; `backfilllab doctor`
  explains what is missing. There is still no way to point BackfillLab at an
  existing server, by design.
- Copying a template is much faster than re-running schema and seed SQL for
  every trial, and guarantees every trial starts from byte-identical data.
- Testcontainers' transitive dependencies (including the `archiver` chain
  with known moderate advisories) are now runtime dependencies; see
  SECURITY.md for the triage.

## Alternatives considered

- **Shelling out to the `docker` CLI:** fewer dependencies, but no reaper (a
  killed CLI leaks containers), and runtime discovery (Docker Desktop,
  Colima, Podman, rootless sockets) would have to be rebuilt.
- **Embedded PostgreSQL binaries (`embedded-postgres`, PGlite):** platform
  specific downloads or not real PostgreSQL; ADR 0004's reasons still hold.
- **Re-running schema and seed for every trial:** simpler, slower, and
  seeding with randomness would have to be re-proven identical every time.
