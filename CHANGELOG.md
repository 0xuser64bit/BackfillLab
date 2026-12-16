# Changelog

All notable changes to BackfillLab are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
uses [semantic versioning](https://semver.org/). The JSON report has its own
`schemaVersion`, which changes only when a field is removed or changes
meaning.

## [0.2.0] - 2026-12-16

### Added

- `statement-timeout` and `lock-timeout` faults: the transaction's first
  write statement fails on the real server with SQLSTATE 57014 or 55P03
  while the connection stays open, exposing scripts that swallow statement
  errors and exit cleanly ([ADR 0017](docs/architecture/decisions/0017-wire-level-statement-error-faults.md)).
  The new `examples/silent-skip` pair fails only under these faults.
- `limits.maxTransactionDurationMs`: fail a trial when a transaction stays
  open longer than the configured duration.
- Concurrent trials now fail when application statements error, reporting
  the failed statement count, first SQLSTATE and message, and showing
  application errors in HTML observations.
- Fault trial details show the normalized SQL statement a fault struck on,
  and a hint identifies a swallowed statement error without blaming trials
  that properly restarted.
- `backfilllab run --bail` stops after the first failing scenario and skips
  starting servers for later PostgreSQL images.
- HTML reports have scenario navigation chips and an expand-all control;
  terminal output always lists comparison exclusions and observed errors
  for failing trials.

### Changed

- Each concurrent workload worker gets its own seeded statement sequence,
  so the run seed fixes what each worker runs regardless of timing.
- Repeated `--trial` ids are deduplicated.

## [0.1.0] - 2026-12-15

First release.

### Added

- `backfilllab run`: runs an unmodified backfill command against disposable
  PostgreSQL databases, injects crashes, ambiguous commits and connection
  loss at exact commit boundaries, restarts it, reruns it and runs it
  alongside application writes, then verifies every trial against a
  calibrated clean run, user invariants and limits.
- Seeded, reproducible runs: the seed fixes the data and the fault plan,
  and every trial has a reproduce command. `--trial`, `--trials`,
  `--exhaustive`, `--parallel` and `--image` control what runs.
- Reports: terminal output with sample rows and likely causes, a versioned
  JSON report (`schemaVersion` 1), a self-contained HTML report with a
  fault timeline, JUnit XML and a Markdown summary, added to the GitHub
  Actions job summary automatically.
- `backfilllab init`: writes an example scenario that passes.
- `backfilllab doctor`: checks Node.js, Docker and the PostgreSQL image.
- Scenario files in TypeScript or JavaScript, validated before anything
  runs, with SQL or command setup steps.
- Four example backfills in `examples/`, each in a broken and a fixed
  version.

[0.2.0]: https://github.com/0xuser64bit/BackfillLab/releases/tag/v0.2.0
[0.1.0]: https://github.com/0xuser64bit/BackfillLab/releases/tag/v0.1.0
