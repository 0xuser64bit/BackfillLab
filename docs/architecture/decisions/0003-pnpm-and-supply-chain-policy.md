# ADR 0003: pnpm with a pinned version and supply-chain guards

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

BackfillLab will execute arbitrary user code against databases, and its own
dependency tree (notably Testcontainers' Docker client) pulls in transitive
packages with install scripts. Installs must be reproducible locally and in
CI, and dependency changes must be reviewable.

## Decision

- Use pnpm, pinned exactly through `packageManager` in `package.json`
  (`pnpm@12.29.0`). pnpm's default `pmOnFail: download` switches to that
  version automatically, and `pnpm/action-setup` reads the same field in CI.
- Commit `pnpm-lock.yaml`; CI and onboarding install with
  `--frozen-lockfile`. Never edit the lockfile by hand.
- Keep settings in `pnpm-workspace.yaml` (pnpm 11+ no longer reads them from
  `.npmrc`) and rely on pnpm 12's secure defaults:
  - `minimumReleaseAge: 1440`: a version must be at least one day old before
    it can be installed, which blunts most malicious-publish incidents;
  - `blockExoticSubdeps: true`: transitive git/tarball dependencies are
    rejected;
  - `strictDepBuilds: true`: any dependency install script that has not been
    reviewed fails the install.
- Record every reviewed install script in `allowBuilds` with a comment
  explaining why it is allowed or denied. Currently all are denied.
- Set `engineStrict: true` so an unsupported Node.js version fails install.
- Pin Biome exactly (its formatting output changes between versions); other
  dependencies use caret ranges constrained by the lockfile.

## Consequences

- A brand-new release cannot be installed for 24 hours. Urgent security
  fixes may need a temporary `minimumReleaseAgeExclude` entry, recorded in
  the commit message.
- Adding a dependency with an install script forces an explicit review.
- Corepack is not required; any pnpm 12 installation bootstraps the pinned
  version.

## Alternatives considered

- **npm:** no equivalent of `strictDepBuilds`/`allowBuilds` or release-age
  gating, and a flat `node_modules` lets code import undeclared dependencies.
- **Yarn (Berry):** capable, but Plug'n'Play compatibility issues with
  native-adjacent tooling are not worth it for a single-package project.
- **Bun:** fast, but would make the package manager differ from the runtime
  we execute user scripts with.
