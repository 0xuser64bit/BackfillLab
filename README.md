# BackfillLab

BackfillLab is a local-first developer tool for testing PostgreSQL backfill
scripts against disposable databases.

> **Status:** repository foundation only. The CLI currently supports `--help`
> and `--version`; no product features are implemented yet.

## Requirements

- Node.js 26 (Active LTS) — see [`.nvmrc`](.nvmrc)
- pnpm 12 — pinned via the `packageManager` field in [`package.json`](package.json)

## Getting started

```bash
pnpm install --frozen-lockfile
pnpm build
node dist/cli/main.js --help
```

## Development commands

| Command | Purpose |
| --- | --- |
| `pnpm dev --help` | Run the CLI from source (Node.js native TypeScript type stripping) |
| `pnpm build` | Compile `src/` to `dist/` with the TypeScript compiler |
| `pnpm clean` | Remove `dist/` |
