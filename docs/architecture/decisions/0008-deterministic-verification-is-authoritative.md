# ADR 0008: Deterministic verification decides pass/fail

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

BackfillLab will tell engineers whether a backfill is safe to run in
production. That verdict must be reproducible and explainable: the same
script, scenario and seed must give the same result. AI-generated analysis
(for example suggested invariants or explanations of a failure) can be
useful, but it is non-deterministic and can be wrong.

## Decision

- Pass/fail is decided only by deterministic checks: SQL assertions and
  invariants evaluated against the database state, plus observed execution
  facts (exit status, retries performed, rows touched).
- Randomness (synthetic data, fault timing) always comes from an explicit,
  recorded seed so any run can be reproduced exactly.
- Any AI-generated content is labelled as a suggestion, kept separate from
  verification results in reports, and can never change a verdict. A
  suggested check only counts once a human turns it into a deterministic
  assertion in the scenario.
- No AI-powered features are in scope for the foundation.

## Consequences

- Reports must separate "verified" results from "suggested" content.
- Verification logic needs thorough tests of its own, including tests that
  prove a broken backfill is detected.

## Alternatives considered

- **Let a model judge the outcome:** not reproducible, not auditable, and
  unacceptable for a safety gate.
- **Snapshot/diff-only verification:** deterministic but too noisy for
  legitimate data changes; it may complement invariants, never replace them.
