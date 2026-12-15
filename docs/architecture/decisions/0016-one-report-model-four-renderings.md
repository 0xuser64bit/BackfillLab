# ADR 0016: One versioned report model, rendered for terminals, browsers and CI

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

The product brief left the report format open: "human-readable terminal
output first, plus a stable machine-readable format for CI". Three
audiences read a run's results, in different places:

- the engineer who wrote the backfill, in a terminal, who needs to know
  what failed, why, and how to reproduce it;
- a reviewer, who needs evidence they can open and share without running
  anything;
- a CI system, which needs pass/fail, per-test results and a summary it can
  show on a pull request.

Every rendering must agree with every other one, and verdicts must come only
from deterministic checks (ADR 0008).

## Decision

**One model.** The engine's results are turned into one `RunReport`
(`src/reporting/report.ts`): the verdict, summary counts, the seed, the
PostgreSQL versions, and per scenario its trials, what was compared and
excluded, notes, rule-based hints and a reproduce command per trial. Every
output is a pure function of that model.

**Four renderings, chosen with flags of `backfilllab run`:**

| Output | Flag | For |
| --- | --- | --- |
| Terminal text (stdout) | always | the engineer: failing trials, a few sample rows, likely causes, the reproduce command |
| JSON | `--json <file\|->` | machines: the `RunReport` itself |
| HTML | `--html <file>` | reviewers: one self-contained file with a fault timeline, row-level diffs, invariant samples and coverage |
| JUnit XML | `--junit <file>` | CI test views: a suite per scenario, a case per trial |
| Markdown | `--markdown <file>`, and automatically `$GITHUB_STEP_SUMMARY` | job summaries and pull request comments |

**Stability.** The JSON report carries `schemaVersion: 1`. Fields may be
added at any time; removing a field or changing its meaning bumps the
version. Trial ids and reproduce commands are stable, so a report from CI
reproduces locally with `backfilllab run <file> --seed N --trial <id>`.

**Safety of the HTML file.** It loads nothing from the network (no fonts,
scripts or styles from elsewhere) and HTML-escapes every value that comes
from a scenario, a backfill's output or the database, so a report can be
attached to CI runs and opened anywhere.

**Hints are labelled guidance.** "Likely causes" come from fixed rules over
the failures (for example, rows that are neither original nor expected after
a crash mean work was applied twice). They appear in every human-facing
rendering under that label and never change a verdict.

## Consequences

- Adding an output means adding a renderer, not touching the engine.
- Reports carry samples of the synthetic data a scenario generated; they
  never contain real data because scenarios never use it (ADR 0007).
- The terminal output shows at most three failing trials in detail; the
  HTML and JSON reports always have everything.
- Keeping the JSON contract stable is now a maintenance duty: a change in
  meaning needs a version bump and a note in the changelog.

## Alternatives considered

- **Terminal output only, parsed by CI:** brittle, and loses the detail
  reviewers need.
- **TAP or a custom line format for CI:** JUnit XML is what CI systems
  (GitHub Actions reporters, GitLab, Jenkins, CircleCI) already display.
- **A hosted dashboard:** out of scope by the product's principles (local
  first, no hosted service).
- **An HTML report built with a front-end framework or loading a CDN:**
  heavier, and unusable offline or behind strict content policies; the
  report needs a little CSS and a few lines of script.
