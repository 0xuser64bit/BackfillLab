# Changelog

All notable changes to BackfillLab are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
uses [semantic versioning](https://semver.org/). The JSON report has its own
`schemaVersion`, which changes only when a field is removed or changes
meaning.

## [1.0.0] - 2026-12-20

First release.

### Added

- `backfilllab run`: runs an unmodified backfill command against disposable
  PostgreSQL databases, injects faults at exact commit boundaries, restarts
  it, reruns it and runs it alongside application writes, then verifies
  every trial against a calibrated clean run, user invariants and limits.
- Faults: `crash` (SIGKILL after a durable commit), `ambiguous-commit`
  (connections dropped after the commit, before the client hears back),
  `connection-loss` (dropped just before the commit), and
  `statement-timeout` and `lock-timeout`, where the transaction's first
  write fails on the real server with SQLSTATE 57014 or 55P03 while the
  connection stays open, exposing scripts that swallow statement errors and
  exit cleanly ([ADR 0017](docs/architecture/decisions/0017-wire-level-statement-error-faults.md)).
- Concurrent trials run application statements alongside the backfill and
  fail when those statements error, reporting the failed statement count,
  the first SQLSTATE and its message. Each worker gets its own seeded
  statement sequence, so the run seed fixes what each worker runs.
- Limits: rows per commit, blocking locks and
  `limits.maxTransactionDurationMs` for transactions that stay open too
  long.
- Seeded, reproducible runs: the seed fixes the data and the fault plan,
  and every trial has a reproduce command. `--trial`, `--trials`,
  `--exhaustive`, `--parallel`, `--bail` and `--image` control what runs.
- Reports: terminal output with sample rows and likely causes, a versioned
  JSON report (`schemaVersion` 1), a self-contained HTML report with a
  fault timeline, row diffs, scenario navigation and the statement each
  fault struck on, JUnit XML and a Markdown summary, added to the GitHub
  Actions job summary automatically.
- `backfilllab init`: writes an example scenario that passes, as a `.mts`
  file so it loads in CommonJS packages too.
- `backfilllab doctor`: checks Node.js, Docker and the PostgreSQL image.
- Scenario files in TypeScript or JavaScript, validated before anything
  runs, with SQL or command setup steps. A scenario that Node.js loads as
  CommonJS fails with the rename or package.json change that fixes it.
- Seven example backfills in `examples/`, each in a broken and a fixed
  version.

[1.0.0]: https://github.com/0xuser64bit/BackfillLab/releases/tag/v1.0.0
