# ADR 0009: A small, pinned set of agent skills and plugins

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

Coding agents do much of the work in this repository. Skills and plugins can
make them markedly more reliable, but every skill also consumes context,
competes for activation, and runs with the agent's permissions. Popular
skill collections contain far more than this project needs.

## Decision

- **Superpowers** (`superpowers@claude-plugins-official`) is enabled at
  project scope in `.claude/settings.json` for its brainstorming, planning,
  test-driven development, systematic debugging, verification and code
  review workflows. Anthropic's official marketplace pins the plugin to a
  reviewed commit. Repository rules override plugin defaults (see
  [the agent workflow](../../ai/agent-workflow.md)).
- **Exactly one third-party skill**, `supabase-postgres-best-practices` from
  `supabase/agent-skills`, is installed: PostgreSQL correctness, locking and
  query guidance is central to this product. The rest of that collection
  (Supabase platform specifics) is not installed.
- Third-party skills are **vendored** with `--copy` into `.claude/skills/`
  and recorded in `skills-lock.json` (source, commit, content hash). They are
  reviewed like code when added or updated, and installed with a pinned
  `skills` CLI version that is at least a day old.
- **Project skills** capture knowledge specific to this repository:
  `backfill-domain-knowledge` (vocabulary and semantics, pointing to the
  canonical docs), `adding-cli-commands` and
  `writing-postgres-integration-tests`.
- **Subagents** are limited to two read-only reviewers
  (`postgres-reviewer`, `test-quality-reviewer`) whose tools exclude editing.
- A unit test validates skill and subagent frontmatter, preloaded skill
  references, vendored skills and links in first-party context documents.

## Consequences

- A clone works offline with all skills; only the Superpowers plugin needs a
  one-time per-machine install.
- Updating a vendored skill is an explicit, reviewable diff.
- Adding a skill requires a reason specific to this project; "popular" is
  not one.

## Alternatives considered

- **Install whole skill collections:** more context noise and accidental
  activation for no project benefit.
- **Symlinked or on-demand skills (not vendored):** depend on network access
  and upstream availability at session start, and changes arrive unreviewed.
- **Many specialized subagents:** each adds maintenance and routing
  ambiguity; two reviewers cover the high-risk areas (SQL and test quality).
