# ADR 0006: Error, exit code and output stream conventions

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

A CLI that will run in CI must be predictable: scripts check exit codes,
pipe stdout and read stderr. Error handling decided ad hoc in each command
drifts quickly, and code that calls `process.exit()` or writes to `console`
directly cannot be tested in-process.

## Decision

- **Exit codes** (`ExitCode` in `src/shared/errors.ts`): `0` success, `1`
  failure, `2` invalid usage, `130` interrupted by Ctrl+C or SIGTERM after
  cleaning up (128 + SIGINT, as shells report it). New codes require an
  update to this ADR.
- **Expected failures** are `BackfillLabError`s carrying a message written
  for the user, a stable `code` (`SCREAMING_SNAKE_CASE`, prefixed by the
  owning module, for example `DATABASE_UNSAFE_TARGET`), an `exitCode` and an
  optional `cause`. They are reported as `error: <message> [<code>]` without
  a stack trace.
- **Everything else is a bug** and is reported with its stack trace, under a
  message that says so.
- `runProgram` (`src/cli/run.ts`) is the only place outcomes become exit
  codes. Commander runs with `exitOverride()` so it throws instead of exiting.
- `src/cli/main.ts` sets `process.exitCode` and never calls `process.exit()`,
  so buffered output is flushed.
- **Streams:** stdout is reserved for command results (help, version,
  reports); diagnostics go to stderr through a small leveled `Logger`
  (`error`, `warn`, `info`, `debug`) formatted as `<level>: <message>`,
  matching Commander's own error style.

## Consequences

- CLI behavior is tested in-process (`test/support/cli.ts`) with captured
  streams; one child-process test covers the real entry point.
- Error codes become part of the public contract once reports expose them.
- The logger has no structured (JSON) output yet; add it when machine-readable
  reports need it, without changing the call sites.

## Alternatives considered

- **A logging library (pino, winston):** structured server logging is the
  wrong default for a human-facing CLI, and adds dependencies.
- **Result types instead of exceptions:** explicit, but would fight
  Commander's and node-postgres's exception-based APIs at every boundary.
