# Testing strategy

Tests are the primary way BackfillLab proves behavior, for humans and AI
agents alike. A change is not done until a test demonstrates it.

## Test layers

| Layer | Location | Runs with | Needs Docker | Use for |
| --- | --- | --- | --- | --- |
| Unit | `test/unit/` (mirrors `src/`) | `pnpm test:unit` | No | Pure logic, CLI parsing and output, error mapping |
| Integration | `test/integration/` | `pnpm test:integration` | Yes | Anything whose correctness depends on PostgreSQL behavior |

Both are Vitest projects defined in [`vitest.config.ts`](../../vitest.config.ts).
`pnpm test` runs both. `pnpm verify` runs unit tests only, so it works
without Docker; run `pnpm test:integration` too whenever database code or
test infrastructure changes. CI always runs both.

## Commands

```bash
pnpm test:unit                                   # fast, no Docker
pnpm test:integration                            # real PostgreSQL
pnpm test                                        # everything
pnpm test:watch                                  # unit tests in watch mode
pnpm vitest run test/unit/cli/program.test.ts    # one file
pnpm vitest run --project unit -t "prints the version"   # by test name
```

Vitest 5 matches `-t` against the full name joined with `>`
(for example `-t "runProgram > reports"`).

## Conventions

- **Name tests after behavior:** `it("rejects an unknown option with the usage
  exit code")`, not `it("works")`.
- **Assert outcomes, not implementation:** exit codes, output, database state.
  Avoid asserting on private helpers or call counts unless the call _is_ the
  behavior.
- **Import explicitly:** `import { describe, expect, it } from "vitest"`; no
  globals.
- **Deterministic:** no sleeps, no wall-clock or network dependence, no
  reliance on test order across files. Use fake timers or explicit seeds for
  anything time- or randomness-dependent.
- **No placeholder tests:** every test must fail if the behavior it names
  breaks. Before trusting a new test, make it fail once (break the code or
  the expectation) and confirm it fails for the right reason.
- **CLI behavior:** use `runCli()` from `test/support/cli.ts`, which runs the
  real program in-process with captured stdout/stderr. Its default
  `startServer` rejects, so a unit test can never start Docker by accident.
  Spawn a child process only to test the entry point itself, or to load a
  module the way Node.js does: Vitest ignores the nearest `package.json`'s
  `"type"`, so `loadScenarioInNode()` (`test/support/load-in-node.ts`) loads
  a scenario in real Node.js when that matters.
- **End to end:** `test/integration/cli/` runs commands with
  `runCliOnTestServer()` (`test/support/cli-integration.ts`) on the shared
  test container, including every directory in `examples/`: a new example
  needs its expected verdicts in `run.test.ts`, or that test fails.

## PostgreSQL integration tests

Architecture and rationale:
[ADR 0004](../architecture/decisions/0004-real-postgresql-via-testcontainers.md).

- The `integration` project's global setup
  (`test/integration/setup/postgres-container.ts`) starts **one** container
  from `POSTGRES_IMAGE` per run and removes it afterwards (Ryuk removes it
  even if the run is killed).
- Inside a test, call `createTestDatabase()` (`test/support/test-database.ts`)
  to get a fresh, empty, uniquely named database. Open clients with
  `database.connect()`; they are closed and the database is dropped
  automatically when the test finishes.
- Create the schema each test needs inside that test (or a helper it calls).
  Never depend on state left by another test.
- Never connect to anything else: no environment connection strings, no
  local databases, no `postgres` system database for test data
  ([ADR 0007](../architecture/decisions/0007-disposable-databases-only.md)).
- Timeouts: 30 s per test and 60 s per hook in the integration project
  (5 s / 10 s for unit tests). If a test needs more, it is usually doing too
  much.

```ts
import { describe, expect, it } from "vitest";
import { createTestDatabase } from "../../support/test-database.ts";

describe("accounts backfill", () => {
  it("fills missing display names", async () => {
    const database = await createTestDatabase();
    const client = await database.connect();
    await client.query("CREATE TABLE accounts (id int PRIMARY KEY, name text)");

    // ...arrange, act, assert against real database state
  });
});
```

### Changing the PostgreSQL version

Edit `POSTGRES_IMAGE` in `test/support/postgres-image.ts`, run
`pnpm test:integration`, and explain the reason in the commit message. The
smoke test asserts that the running server's major version matches the tag.

## Test-driven development

For non-trivial behavior, write the test first:

1. Write one failing test that names the behavior.
2. Run it and confirm it fails for the expected reason (not a typo or import
   error).
3. Write the minimum code to pass, run the test again.
4. Refactor with the test green, then run `pnpm verify`.

## Continuous integration

[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) runs on every
push to `main` and every pull request, in three parallel jobs:

| Job | Runs |
| --- | --- |
| Format, lint, typecheck, unit tests, build | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`, `pnpm build`, CLI `--version`/`--help` smoke test |
| PostgreSQL integration tests | `pnpm test:integration` (Docker is available on the runner) |
| Packaged CLI | `pnpm pack`, installed into a new project with npm; `doctor`, `init` and `run` on the example it writes; then a run of `examples/` whose HTML report is kept as an artifact |
| Dependency hygiene | `pnpm dedupe --check`, `pnpm audit --audit-level high` |

All jobs install with `pnpm install --frozen-lockfile`. See
[ADR 0010](../architecture/decisions/0010-ci-and-agent-guardrails.md).
