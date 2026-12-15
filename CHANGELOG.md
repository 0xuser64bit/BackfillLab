# Changelog

All notable changes to BackfillLab are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
uses [semantic versioning](https://semver.org/). The JSON report has its own
`schemaVersion`, which changes only when a field is removed or changes
meaning.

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

[0.1.0]: https://github.com/0xuser64bit/BackfillLab/releases/tag/v0.1.0
