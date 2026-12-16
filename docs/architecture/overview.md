# Architecture overview

BackfillLab is a **CLI-first modular monolith**: one npm package, one
process, with feature modules separated by explicit directory boundaries
rather than by packages or services ([ADR 0001](decisions/0001-cli-first-modular-monolith.md)).

## Current modules

| Module | Responsibility | May depend on |
| --- | --- | --- |
| `src/cli/` | The command tree (`program.ts`) and one module per command in `commands/` (`run`, `init`, `doctor`), progress lines on stderr (`progress.ts`), turning outcomes into exit codes (`run.ts`), the only reader of environment variables (`environment.ts`) and the composition root (`main.ts`) that wires process streams, argv and Ctrl+C | every feature module |
| `src/database/` | Starting the disposable PostgreSQL server (`startPostgresServer`) and the only code that creates, copies and drops databases (`createDatabaseManager`), guarded by generated names ([ADR 0011](decisions/0011-runtime-disposable-postgresql.md)) | `src/shared/` |
| `src/runner/` | Running a backfill: PostgreSQL protocol framing (`protocol.ts`), per-connection commit tracking (`session.ts`), the fault-injecting proxy (`proxy.ts`), the process supervisor (`process.ts`) and the child environment allow-list (`environment.ts`) ([ADR 0012](decisions/0012-unmodified-scripts-behind-a-fault-injecting-proxy.md)) | `src/database/`, `src/scenario/`, `src/shared/` |
| `src/scenario/` | The scenario vocabulary users write (`defineScenario`, fault kinds), validation with defaults (`validate.ts`), loading and discovery of `*.scenario.ts` files (`load.ts`) ([ADR 0013](decisions/0013-scenarios-are-typescript-modules.md)) | `src/database/` (default image), `src/shared/` |
| `src/verification/` | Deciding whether a trial's final state is correct: catalog listing, calibration and fingerprints (`snapshot.ts`), per-table comparison with the clean run (`compare.ts`) and user invariants in read-only transactions (`invariants.ts`) ([ADR 0014](decisions/0014-differential-verification-with-calibration.md)) | `src/scenario/` |
| `src/engine/` | Running a scenario end to end: seeded trial plans (`plan.ts`), template setup (`setup.ts`), one backfill execution with restarts (`execute.ts`), the concurrent workload (`workload.ts`) and the orchestrator that clones, runs and verifies every trial (`run-scenario.ts`), and running many scenarios with one server per PostgreSQL image (`run.ts`) ([ADR 0015](decisions/0015-seeded-trial-plans-and-run-orchestration.md)) | `src/database/`, `src/runner/`, `src/scenario/`, `src/verification/`, `src/shared/` |
| `src/reporting/` | Turning results into one versioned `RunReport` (`report.ts`) with rule-based hints (`hints.ts`), and rendering it for terminals, browsers (self-contained HTML), CI (JUnit XML) and job summaries (Markdown) ([ADR 0016](decisions/0016-one-report-model-four-renderings.md)) | `src/engine/` (result types), `src/runner/`, `src/verification/` |
| `src/scaffold/` | The example scenario `backfilllab init` writes (`templates.ts`) | nothing internal |
| `src/index.ts` | The package's public API: what scenario files import | `src/scenario/` |
| `src/shared/` | Cross-cutting primitives with no product knowledge: `BackfillLabError`, `ExitCode`, `createLogger`, a seeded random generator (`random.ts`), duration/plural formatting (`format.ts`) and `mapWithLimit` (`concurrency.ts`) | nothing internal |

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

## How a scenario runs

Load and validate the scenario → start a disposable PostgreSQL server and an
unprivileged role → build and freeze a template from the schema and seed
steps → run the backfill twice without faults (expected state and
calibration) → run each planned trial on its own clone, behind the
fault-injecting proxy, restarting it after faults → verify each trial
against the clean run, its invariants and limits → build one report and
render it → drop every database and stop the server.

## Testing architecture

Two Vitest projects: `unit` (no Docker) and `integration` (one disposable
PostgreSQL container per run, one fresh database per test). See
[docs/development/testing.md](../development/testing.md) and
[ADR 0004](decisions/0004-real-postgresql-via-testcontainers.md).

## Decisions

All architectural decisions and their rationale are recorded in
[decisions/](decisions/README.md).
