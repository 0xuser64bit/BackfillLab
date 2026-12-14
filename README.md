# BackfillLab

BackfillLab is a local-first developer tool for testing PostgreSQL backfill
scripts against disposable databases.

> **Status:** repository foundation only. The CLI currently supports `--help`
> and `--version`; no product features are implemented yet.

## Requirements

- Node.js 26 (Active LTS) — see [`.nvmrc`](.nvmrc)
- pnpm 12 — pinned via the `packageManager` field in [`package.json`](package.json)
- Docker (or another Docker-compatible runtime) — only for integration tests,
  which start a disposable PostgreSQL container via Testcontainers

## Getting started

```bash
pnpm install --frozen-lockfile
pnpm build
node dist/cli/main.js --help
```

## Development commands

| Command                             | Purpose                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------- |
| `pnpm verify`                       | Run every local check below except integration tests (run before committing) |
| `pnpm dev --help`                   | Run the CLI from source (Node.js native TypeScript type stripping)           |
| `pnpm build`                        | Compile `src/` to `dist/` with the TypeScript compiler                       |
| `pnpm typecheck`                    | Type-check sources, tests and config without emitting                        |
| `pnpm format:check` / `pnpm format` | Check / apply Biome formatting                                               |
| `pnpm lint`                         | Biome lint rules and import ordering (warnings fail)                         |
| `pnpm fix`                          | Apply formatting, safe lint fixes and import ordering                        |
| `pnpm test`                         | Run all Vitest projects                                                      |
| `pnpm test:unit`                    | Run unit tests only (no Docker needed)                                       |
| `pnpm test:integration`             | Run PostgreSQL integration tests in a disposable container (Docker needed)   |
| `pnpm test:watch`                   | Re-run unit tests on change                                                  |
| `pnpm clean`                        | Remove `dist/`                                                               |
