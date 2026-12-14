# AGENTS.md

Canonical engineering instructions for AI coding agents and humans working in
this repository. Tool-specific entry points (such as `CLAUDE.md`) import this
file; keep shared guidance here, not in them.

## Project

BackfillLab is a local-first CLI for testing PostgreSQL backfill scripts
against disposable databases. **Current state: foundation only.** The CLI
supports `--help` and `--version`; quality tooling and real-PostgreSQL test
infrastructure exist. No product features are implemented yet.

## Read before you change anything

| When you are… | Read first |
| --- | --- |
| Starting any task | [docs/architecture/overview.md](docs/architecture/overview.md) |
| Deciding product behavior or scope | [docs/product/brief.md](docs/product/brief.md) |
| Writing or changing tests | [docs/development/testing.md](docs/development/testing.md) |
| Working on backfill semantics (batches, retries, checkpoints, invariants) | [.claude/skills/backfill-domain-knowledge/SKILL.md](.claude/skills/backfill-domain-knowledge/SKILL.md) |
| Touching SQL or database code | ADRs [0004](docs/architecture/decisions/0004-real-postgresql-via-testcontainers.md), [0007](docs/architecture/decisions/0007-disposable-databases-only.md), [0008](docs/architecture/decisions/0008-deterministic-verification-is-authoritative.md) |
| Revisiting a technology or design choice | [docs/architecture/decisions/](docs/architecture/decisions/README.md) |
| Planning how to work | [docs/ai/agent-workflow.md](docs/ai/agent-workflow.md) |
| Setting up a machine | [docs/development/setup.md](docs/development/setup.md) |
| Handling secrets, dependencies, CI or agent permissions | [SECURITY.md](SECURITY.md) |

## Commands

```bash
pnpm install --frozen-lockfile   # install exactly what the lockfile pins
pnpm verify                      # format:check, lint, typecheck, unit tests, build
pnpm test:integration            # real PostgreSQL via Testcontainers (Docker)
pnpm fix                         # apply formatting, safe lint fixes, import order
pnpm dev --help                  # run the CLI from source
```

## Repository map

| Path | Responsibility |
| --- | --- |
| `src/cli/` | Commander program (`createProgram`), error-to-exit-code mapping (`runProgram`), composition root (`main.ts`) |
| `src/shared/` | Cross-cutting primitives: `BackfillLabError`, `ExitCode`, logger |
| `test/unit/` | Fast, Docker-free tests; mirrors `src/` |
| `test/integration/` | Tests against a real disposable PostgreSQL container |
| `test/support/` | Test helpers: `runCli`, `createTestDatabase`, pinned image |
| `docs/` | Product brief, architecture, ADRs, development and agent guides |

## Engineering rules

1. Read the relevant product and architecture docs before modifying code.
2. Inspect existing implementations before adding an abstraction; extend what
   exists instead of building parallel structures.
3. Prefer test-driven development for non-trivial behavior: write the failing
   test first, watch it fail for the right reason, then implement.
4. Database-specific behavior is tested against real PostgreSQL
   (`test/integration/`), never against mocks of `pg`.
5. Never use production credentials, real connection strings or customer data
   anywhere: code, tests, fixtures, docs or logs.
6. Never run potentially destructive database operations against an arbitrary
   connection string. Database work is restricted to explicitly provisioned
   disposable environments (see ADR 0007).
7. Keep module boundaries explicit (see the architecture overview). No
   speculative abstractions, plugin systems or configuration nobody needs yet.
8. Update architecture docs, and add or supersede an ADR, when a decision
   materially changes.
9. Run the relevant checks before every commit, and never claim a check passed
   without running it in this session and reading its output.

## Code conventions

- **TypeScript:** strict ESM. Relative imports include the `.ts` extension;
  use `import type` for type-only imports.
- **Erasable syntax only:** no `enum`, `namespace` or constructor parameter
  properties, because Node.js runs `src/` directly. Use `as const` objects.
- **Output:** never use `console`. Command results go to stdout through the
  injected `CliOutput`; diagnostics go to stderr through the `Logger`.
- **Process state:** only `src/cli/main.ts` touches `process` (argv, streams,
  exit code). Do not call `process.exit()`. Do not read `process.env` outside
  a dedicated configuration module (lint-enforced).
- **Errors:** throw `BackfillLabError` with a stable `code` for failures the
  user can act on. Let unexpected errors propagate: they are reported as bugs
  with a stack trace.
- **Dependencies:** every new dependency needs a reason that would survive
  review. Significant ones get an ADR. New install scripts must be reviewed
  and recorded in `pnpm-workspace.yaml` (`allowBuilds`). Never hand-edit
  `pnpm-lock.yaml`.

## Git

- Small, logical commits using Conventional Commits (`feat:`, `fix:`,
  `test:`, `docs:`, `chore:`, `refactor:`, `ci:`).
- Before committing: run `pnpm verify` (plus `pnpm test:integration` when
  database code or test infrastructure changed), inspect the staged diff, and
  check for secrets, generated artifacts and unrelated changes.
- Never amend commits, force-push, push without explicit permission,
  bypass hooks (`--no-verify`), discard uncommitted work (`reset --hard`,
  `clean -f`) or change git configuration. Claude Code hooks block these;
  other agents must follow the rule on their own.

## Not built yet

The backfill execution engine, synthetic data generation, failure injection,
retry/checkpoint handling, idempotency and integrity verification, reports,
CI integration and any AI-powered analysis are **future work**. Do not start
them as a side effect of another task; see the product brief for scope.
