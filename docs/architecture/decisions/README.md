# Architecture decision records

Each ADR records one decision: the context, what was decided, its
consequences, and the alternatives that were rejected. ADRs explain _why_;
the code shows _what_.

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](0001-cli-first-modular-monolith.md) | CLI-first modular monolith in a single package | Accepted |
| [0002](0002-typescript-on-node-lts-without-a-bundler.md) | Strict TypeScript on Node.js Active LTS, no bundler | Accepted |
| [0003](0003-pnpm-and-supply-chain-policy.md) | pnpm with a pinned version and supply-chain guards | Accepted |
| [0004](0004-real-postgresql-via-testcontainers.md) | `pg` driver and real PostgreSQL tests via Testcontainers | Accepted |
| [0005](0005-biome-and-vitest.md) | Biome for formatting/linting, Vitest for tests | Accepted |
| [0006](0006-errors-exit-codes-and-output-streams.md) | Error, exit code and output stream conventions | Accepted |
| [0007](0007-disposable-databases-only.md) | Operate only on provisioned disposable databases | Accepted |
| [0008](0008-deterministic-verification-is-authoritative.md) | Deterministic verification decides pass/fail | Accepted |
| [0009](0009-curated-agent-skills-and-plugins.md) | A small, pinned set of agent skills and plugins | Accepted |
| [0010](0010-ci-and-agent-guardrails.md) | Least-privilege CI and deterministic agent guardrails | Accepted |
| [0011](0011-runtime-disposable-postgresql.md) | Provision disposable PostgreSQL at runtime with Testcontainers | Accepted |
| [0012](0012-unmodified-scripts-behind-a-fault-injecting-proxy.md) | Run unmodified backfill scripts behind a fault-injecting protocol proxy | Accepted |
| [0013](0013-scenarios-are-typescript-modules.md) | Scenarios are TypeScript modules with SQL or command setup steps | Accepted |
| [0014](0014-differential-verification-with-calibration.md) | Verify trials against a calibrated clean run, plus invariants | Accepted |
| [0015](0015-seeded-trial-plans-and-run-orchestration.md) | Seeded trial plans, clone-per-trial orchestration and restart policy | Accepted |
| [0016](0016-one-report-model-four-renderings.md) | One versioned report model, rendered for terminals, browsers and CI | Accepted |
| [0017](0017-wire-level-statement-error-faults.md) | Statement-error faults by substituting a failing statement | Accepted |
| [0018](0018-application-traffic-and-transaction-duration-in-verdicts.md) | Application traffic errors and transaction duration belong in the verdict | Accepted |

## Writing a new ADR

1. Copy [template.md](template.md) to `NNNN-short-title.md` with the next
   number.
2. Fill in every section; "Alternatives considered" is not optional.
3. Add it to the table above in the same commit as the change it describes.
4. Never rewrite an accepted ADR's decision. Supersede it with a new ADR and
   set the old one's status to `Superseded by NNNN`.
