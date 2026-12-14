# ADR 0005: Biome for formatting and linting, Vitest for tests

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

The project needs a formatter, a linter and a test runner that are fast
enough to run before every commit and simple enough that agents and humans
run them consistently.

## Decision

- **Biome** (pinned exactly) formats and lints TypeScript and JSON and
  organizes imports. Biome's Markdown formatter is disabled: in 2.6 it does
  not recognize YAML frontmatter and inserts a blank line after the opening
  `---` of skill and subagent files (`.claude/**/*.md`), a form their loaders
  are not guaranteed to accept. Markdown follows `.editorconfig` only.
- Lint warnings fail the lint step (`--error-on-warnings`). On top of the
  recommended rules:
  - `noConsole`: output goes through `CliOutput`/`Logger` (ADR 0006);
  - `noProcessEnv`: environment access belongs in one configuration module;
  - `noFloatingPromises`, `noMisusedPromises` (nursery, type-aware): an
    unawaited database call is a correctness bug in this domain.
- **Vitest** runs tests, split into two projects: `unit` and `integration`
  (ADR 0004). Tests import `describe`/`it`/`expect` explicitly.
  `restoreMocks`, `unstubEnvs` and `unstubGlobals` are enabled so tests
  cannot leak state.
- `tsc` remains the only type checker; Vitest does not type-check.

## Consequences

- One fast binary replaces ESLint + Prettier + their plugin ecosystem.
- Biome's nursery rules may change between versions; the exact pin keeps
  results stable until we upgrade deliberately.
- Rules that need full type information (as in typescript-eslint) are only
  partly available; `tsc` strict mode covers most of the gap.

## Alternatives considered

- **ESLint + Prettier + typescript-eslint:** the richest rule set, but slower,
  more configuration, and typescript-eslint needs the TypeScript compiler API,
  which TypeScript 7.0 does not ship (ADR 0002).
- **Node.js built-in test runner (`node --test`):** zero dependencies, but
  weaker project separation, global setup, filtering and assertion ergonomics.
- **Jest:** slower, and ESM plus TypeScript support needs extra transforms.
