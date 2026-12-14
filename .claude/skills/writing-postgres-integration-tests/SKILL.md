---
name: writing-postgres-integration-tests
description: Use when writing, changing or debugging tests that need a real PostgreSQL database, or when editing test/integration/ or test/support/test-database.ts. Explains createTestDatabase, isolation, cleanup, concurrency tests, timeouts and database safety rules for tests.
---

# Writing PostgreSQL integration tests

## Read first

- `docs/development/testing.md` (section "PostgreSQL integration tests")
- `test/support/test-database.ts` and
  `test/integration/database/postgres-connectivity.test.ts`

## Non-negotiable rules

- Use only databases from `createTestDatabase()`. Never read a connection
  string from the environment, never connect to a local or shared database,
  never put test data in the `postgres` system database.
- Synthetic data only; no real emails, names or credentials. Use
  `example.test` domains.
- Do not mock `pg` to test database behavior. If it depends on PostgreSQL,
  it runs against PostgreSQL.

## Template

```ts
import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../support/test-database.ts";

describe("<behavior under test>", () => {
  it("<observable outcome>", async () => {
    const database = await createTestDatabase();
    const client = await database.connect();
    await client.query("CREATE TABLE ...");

    // act

    const { rows } = await client.query("SELECT ...");
    expect(rows).toEqual([...]);
  });
});
```

Place files under `test/integration/<area>/<name>.test.ts`.

## How the helper behaves

- `createTestDatabase()` must be called inside a test (not `beforeAll`): it
  registers cleanup with `onTestFinished`.
- Every call creates a new empty `bfl_test_<hex>` database. Create the
  schema the test needs in the test itself.
- Clients from `database.connect()` are closed, then the database is dropped
  `WITH (FORCE)`, after the test, even when it fails.
- Need a `Pool` or another kind of client? Extend the helper so it tracks and
  closes it. An untracked client whose database is force-dropped emits an
  `error` event that can crash the worker.

## Concurrency and interruption tests

- Open one client per simulated actor with `database.connect()`.
- Coordinate with database primitives (explicit `BEGIN`, row locks,
  `pg_advisory_lock`, polling `pg_locks`/`pg_stat_activity`), never with
  `setTimeout` sleeps.
- Set `lock_timeout`/`statement_timeout` in the session so a deadlock fails
  fast instead of hitting the 30 s test timeout.
- To simulate a killed connection, use `pg_terminate_backend(pid)` from
  another client and assert on the resulting database state.

## Gotchas

- `bigint` and `numeric` come back as strings; `timestamptz` comes back as a
  `Date`.
- Await every query; Biome's `noFloatingPromises` flags most misses.
- Order results explicitly (`ORDER BY`) before asserting on arrays.
- `DEBUG=testcontainers* pnpm test:integration` shows container logs.

## Before committing

Run `pnpm test:integration` and `pnpm verify`, then ask the
`test-quality-reviewer` (and, for SQL-heavy changes, `postgres-reviewer`)
subagent to review the changed files.
