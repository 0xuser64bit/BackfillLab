# ADR 0001: CLI-first modular monolith

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

BackfillLab is a local developer tool. Its core loop is: provision a
disposable database, run a user's script against it, verify, report. That
loop runs on one machine (a laptop or CI runner) and needs no network
service. The product is early: module boundaries will move as the first
features are built.

## Decision

- Ship a single npm package exposing a `backfilllab` CLI built with
  Commander.
- Organize code as a modular monolith: feature modules under `src/<module>/`
  with explicit, inward-pointing dependencies, and cross-cutting primitives
  in `src/shared/` (see the [architecture overview](../overview.md)).
- Keep `src/cli/main.ts` as the only module that touches process state.
- Create a module only when the first feature that needs it is built.

## Consequences

- One build, one test run, one version: simple to develop, release and debug.
- Boundaries are enforced by convention and review, not by package
  manifests. If a boundary keeps being violated, that is the signal to add
  tooling (or split a package), not before.
- A future non-CLI surface (for example a programmatic API for CI
  integrations) can reuse the feature modules directly.

## Alternatives considered

- **Monorepo with multiple packages (pnpm workspaces, Turborepo):** adds
  release, versioning and build orchestration overhead with no consumer that
  needs separately versioned packages.
- **Web application or service (Next.js, NestJS):** contradicts the
  local-first goal and adds hosting, auth and state the product does not need.
- **Heavier CLI frameworks (oclif):** plugin systems and generators solve
  problems we do not have; Commander covers parsing, help and version with no
  transitive dependencies.
