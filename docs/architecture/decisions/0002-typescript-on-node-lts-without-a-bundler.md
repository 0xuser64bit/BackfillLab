# ADR 0002: Strict TypeScript on Node.js Active LTS, without a bundler

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

Users will write their backfill scripts in TypeScript, and BackfillLab must
execute them faithfully, so our own toolchain should be close to plain
Node.js. Node.js 26 ("Lithium") became Active LTS on 2026-10-28 and supports
running TypeScript directly through type stripping. TypeScript 7.0 (the
native compiler) changed several defaults: `types` is `[]`, `strict` is on,
and legacy options such as `baseUrl` and `moduleResolution: node10` were
removed. TypeScript 7.0 ships no JavaScript compiler API yet.

## Decision

- Target Node.js 26: `.nvmrc` pins the major line, `engines.node` requires
  `>=26`, and pnpm's `engineStrict` makes a wrong version fail installation.
- TypeScript 7 in strict mode with extra checks (`noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, ...).
- ESM only (`"type": "module"`, `module`/`moduleResolution: nodenext`).
- Relative imports use `.ts` extensions (`allowImportingTsExtensions`);
  `rewriteRelativeImportExtensions` rewrites them to `.js` when `tsc` emits.
- `erasableSyntaxOnly` forbids syntax that type stripping cannot run
  (`enum`, `namespace`, parameter properties).
- Development runs `node src/cli/main.ts` directly; `tsc -p
  tsconfig.build.json` compiles `src/` to `dist/` for the published `bin`.
- `tsconfig.json` type-checks everything (`src`, `test`, config) without
  emitting; `tsconfig.build.json` emits only `src`.
- `types: ["node"]` is listed explicitly because TypeScript 7 no longer
  includes `@types/*` automatically. Tests import Vitest APIs explicitly
  (no globals).

## Consequences

- No `tsx`, `ts-node`, bundler or transpiler dependency; source runs as-is.
- The same source is executed by Node.js, Vitest and `tsc`, so there is one
  module resolution story.
- Contributors need Node.js 26; older lines fail fast at install.
- If a tool ever needs the TypeScript compiler API (for example
  typescript-eslint), it must use TypeScript 6 through the
  `@typescript/typescript6` alias until TypeScript 7.1 ships an API.

## Alternatives considered

- **Node.js 24 (Maintenance LTS):** still supported, but it is no longer the
  Active LTS line; starting a new project on it shortens its support runway.
- **`tsx` for development:** works, but adds a dependency and a second
  transpiler whose behavior can differ from Node.js type stripping.
- **Bundling (esbuild, tsup, rolldown):** a CLI with few dependencies gains
  nothing from bundling, and bundles make stack traces and debugging harder.
- **`.js` import specifiers in TypeScript sources:** the classic NodeNext
  style, but Node.js type stripping cannot resolve them to `.ts` files.
