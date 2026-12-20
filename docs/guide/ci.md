# Running in CI

BackfillLab needs Node.js 26 and a Docker daemon, which GitHub-hosted Ubuntu
runners provide. A run exits with `0` when every scenario passes, `1` when
any fails or cannot run, `2` on invalid usage and `130` when interrupted
(Ctrl+C), so it can gate a pull request like any test suite.

## GitHub Actions

```yaml
name: Backfills

on:
  pull_request:
    paths: ["backfills/**", "migrations/**"]

permissions:
  contents: read

jobs:
  backfills:
    runs-on: ubuntu-24.04
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 26
      - run: npm ci
      - name: Test backfills under interruption
        run: npx backfilllab run backfills --junit backfilllab.xml --html backfilllab.html
      - name: Keep the HTML report
        if: ${{ !cancelled() }}
        uses: actions/upload-artifact@v7
        with:
          name: backfilllab-report
          path: backfilllab.html
```

- When `GITHUB_STEP_SUMMARY` is set, BackfillLab appends its Markdown
  summary to the job summary: the verdict, a table of scenarios and, for
  each failing scenario, its failing trials, sample differing rows, the
  likely causes and a command to reproduce it locally.
- `--junit` writes JUnit XML that test-report actions and most CI systems
  display per scenario and trial. Faults that were never reached are
  reported as skipped.
- The HTML report is one self-contained file (no network access needed),
  suitable as a build artifact, with scenario navigation and an expand-all
  control.
- Add `--bail` to stop after the first failing scenario and skip starting
  servers for later PostgreSQL images.
- Pin actions to commit SHAs in your own workflow, as this repository does.

## Reproducing a CI failure locally

The terminal, JSON, HTML and Markdown reports print the seed, and the JSON
and HTML reports give every failing trial a reproduce command (the terminal
and Markdown summary show one for the first failing trial of each
scenario), for example:

```bash
npx backfilllab run backfills/prices.scenario.ts --seed 2841922 --trial crash@7
```

The seed fixes both the seed data and the fault plan, so the same trial
strikes at the same commit on your machine.

## Machine-readable results

`--json <file>` (or `--json -` for stdout, which moves the terminal report
to stderr) writes the versioned report every other format is rendered from.
Its top-level fields are `schemaVersion` (currently `1`), `tool`,
`startedAt`, `durationMs`, `seed`, `postgres`, `passed`, `summary` and
`scenarios`; each trial has an `id`, a `status` (`passed`, `failed` or
`not-reached`), its `failures`, the `execution` with every attempt's exit
and output tail, state differences, invariant results, observations (server
errors, blocking locks, workload statistics), the fault target statement and
a `reproduce` command. Fields are only added within a schema version;
anything else bumps `schemaVersion`
([ADR 0016](../architecture/decisions/0016-one-report-model-four-renderings.md)).

## Speed

Each trial copies a template database, runs the backfill and compares the
result, so cost grows with the size of the seed data. Keep seeds to the
smallest data that exercises every branch of the backfill (a few batches'
worth), and use `--parallel` to run more trials at once on bigger runners.
One PostgreSQL container is started per distinct image and reused for every
scenario that uses it.
