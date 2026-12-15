# Architecture overview

BackfillLab is a **CLI-first modular monolith**: one npm package, one
process, with feature modules separated by explicit directory boundaries
rather than by packages or services ([ADR 0001](decisions/0001-cli-first-modular-monolith.md)).

## Current modules

| Module | Responsibility | May depend on |
| --- | --- | --- |
| `src/cli/` | Command definitions (`program.ts`), turning outcomes into exit codes (`run.ts`), and the composition root (`main.ts`) that wires process streams and argv | `src/shared/`, future feature modules |
| `src/database/` | Starting the disposable PostgreSQL server (`startPostgresServer`) and the only code that creates, copies and drops databases (`createDatabaseManager`), guarded by generated names ([ADR 0011](decisions/0011-runtime-disposable-postgresql.md)) | `src/shared/` |
| `src/runner/` | Running a backfill: PostgreSQL protocol framing (`protocol.ts`), per-connection commit tracking (`session.ts`), the fault-injecting proxy (`proxy.ts`), the process supervisor (`process.ts`) and the child environment allow-list (`environment.ts`) ([ADR 0012](decisions/0012-unmodified-scripts-behind-a-fault-injecting-proxy.md)) | `src/database/`, `src/scenario/`, `src/shared/` |
| `src/scenario/` | The scenario vocabulary users write (`defineScenario`, fault kinds), validation with defaults (`validate.ts`), loading and discovery of `*.scenario.ts` files (`load.ts`) ([ADR 0013](decisions/0013-scenarios-are-typescript-modules.md)) | `src/database/` (default image), `src/shared/` |
| `src/verification/` | Deciding whether a trial's final state is correct: catalog listing, calibration and fingerprints (`snapshot.ts`), per-table comparison with the clean run (`compare.ts`) and user invariants in read-only transactions (`invariants.ts`) ([ADR 0014](decisions/0014-differential-verification-with-calibration.md)) | `src/scenario/` |
| `src/engine/` | Running a scenario end to end: seeded trial plans (`plan.ts`), template setup (`setup.ts`), one backfill execution with restarts (`execute.ts`), the concurrent workload (`workload.ts`) and the orchestrator that clones, runs and verifies every trial (`run-scenario.ts`) ([ADR 0015](decisions/0015-seeded-trial-plans-and-run-orchestration.md)) | `src/database/`, `src/runner/`, `src/scenario/`, `src/verification/`, `src/shared/` |
| `src/index.ts` | The package's public API: what scenario files import | `src/scenario/` |
| `src/shared/` | Cross-cutting primitives with no product knowledge: `BackfillLabError`, `ExitCode`, `createLogger`, a seeded random generator (`random.ts`) and `mapWithLimit` (`concurrency.ts`) | nothing internal |

Test-only code lives outside `src/` and never ships:

| Path | Responsibility |
| --- | --- |
| `test/unit/` | Fast, hermetic tests; directory layout mirrors `src/` |
| `test/integration/` | Tests against a real PostgreSQL container; `setup/` holds the Vitest global setup |
| `test/support/` | Shared helpers: `runCli` (in-process CLI), `createTestDatabase` (isolated database), `testPostgresServer`/`createTestDatabaseManager` (product database modules on the test container), `wire.ts` (raw protocol message builders), `POSTGRES_IMAGE` |

## Dependency rules

- Dependencies point inward: `cli` → feature modules → `shared`. `shared`
  imports nothing from other modules. No import cycles.
- Only `src/cli/main.ts` touches process-level state (`process.argv`,
  `process.stdout`/`stderr`, `process.exitCode`). Everything else receives
  what it needs as parameters, which keeps it testable in-process.
- Environment variables are read only by a dedicated configuration module
  (none exists yet; Biome's `noProcessEnv` rule enforces this).
- A feature module exposes a small public surface from the files other
  modules import; do not reach into another module's internals.

## Cross-cutting conventions

Details and rationale: [ADR 0006](decisions/0006-errors-exit-codes-and-output-streams.md).

- **Output streams:** stdout carries command results only (help, version,
  future reports) so output can be piped and parsed. Diagnostics go to
  stderr via the `Logger`.
- **Errors:** expected, user-actionable failures are `BackfillLabError`s with
  a stable `code` and an `ExitCode`. Anything else is a bug and is reported
  with its stack trace. `runProgram` is the single place errors become exit
  codes.
- **Exit codes:** `0` success, `1` failure, `2` invalid usage.

## Build and runtime

- Node.js 26 (Active LTS) runs `src/*.ts` directly via native type stripping
  during development (`pnpm dev`); `tsc` compiles to `dist/` for the `bin`
  entry ([ADR 0002](decisions/0002-typescript-on-node-lts-without-a-bundler.md)).
- No bundler, transpiler or runtime framework beyond Commander.

## Planned modules (provisional)

These names exist to orient future work. **None exist yet**; create each one
only when the first feature that needs it is built, and revise this table
when reality differs.

| Planned module | Will own |
| --- | --- |
| `src/reporting/` | Rendering results for terminals and CI |

Expected flow once built: CLI → load scenario → provision disposable database
→ apply schema and seed data → run backfill with injected faults → verify
invariants → report.

## Testing architecture

Two Vitest projects: `unit` (no Docker) and `integration` (one disposable
PostgreSQL container per run, one fresh database per test). See
[docs/development/testing.md](../development/testing.md) and
[ADR 0004](decisions/0004-real-postgresql-via-testcontainers.md).

## Decisions

All architectural decisions and their rationale are recorded in
[decisions/](decisions/README.md).
