# ADR 0013: Scenarios are TypeScript modules with SQL or command setup steps

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

The product brief leaves two questions open: how a user describes a
**scenario** (schema, seed data, faults, invariants) and how the user's
**schema** reaches the disposable database. Users are backend engineers
writing TypeScript; their schemas live in SQL files or in a migration tool
(Prisma, Knex, node-pg-migrate, Rails, Flyway...). Every run must be
reproducible from the scenario plus a recorded seed (ADR 0008).

## Decision

- A scenario is a file named `*.scenario.ts` (or `.mts`, `.js`, `.mjs`)
  whose default export is `defineScenario({...})` from the `backfilllab`
  package. `defineScenario` is an identity function that exists for editor
  completion and type checking. Node.js type stripping loads `.ts` files
  directly, so no build step or loader is involved.
- `backfilllab run` with no arguments discovers `**/*.scenario.*` files,
  skipping `node_modules`, `.git`, `dist` and `build`.
- `schema` and `seed` are lists of **setup steps**, each one of: a path to a
  `.sql` file (relative to the scenario), inline `{ sql }`, or
  `{ command }`, which runs any program (for example the project's own
  migration tool) with `DATABASE_URL` and the libpq `PG*` variables pointing
  at the template database. Steps run as the unprivileged role that owns the
  database.
- Seed SQL runs after `SELECT setseed(...)` derived from the run's seed, so
  `random()` reproduces exactly; seed commands receive `BACKFILLLAB_SEED`.
- Everything has a default except `schema` and `backfill.command`. The
  validator (`src/scenario/validate.ts`) reads every referenced file up
  front, rejects unknown settings with a "did you mean" hint, reports every
  problem at once with its path, and refuses settings that would redirect
  the backfill's database connection (`DATABASE_URL`, `PG*`, `BACKFILLLAB*`).
  Invalid scenarios exit with the usage code (2).
- The package's `exports` carry a `backfilllab-source` condition pointing at
  `src/index.ts`; this repository's type checking, tests and `pnpm dev` use
  it so in-repository examples work without a build. Published packages
  resolve to `dist/`.

## Consequences

- Scenarios get type checking, comments and code reuse for free, and are
  versioned next to the backfill they test.
- Arbitrary seeding logic remains possible through a command step.
- Scenario files must use erasable TypeScript syntax (no `enum` or
  `namespace`), the same restriction ADR 0002 applies to this repository.

## Alternatives considered

- **YAML or JSON scenario files:** no types, no comments in JSON, no reuse,
  and inline SQL in YAML is awkward to read and edit.
- **A custom loader or bundler for TypeScript (tsx, esbuild):** unnecessary
  on Node.js 26, and another place where behavior can differ from Node.js.
- **Running the user's migration tool implicitly:** too many tools to
  detect reliably; an explicit command step costs one line.
- **Schema introspection from an existing database (`pg_dump`):** would
  need a connection to a real database, which ADR 0007 forbids.
