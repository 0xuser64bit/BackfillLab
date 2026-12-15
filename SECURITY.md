# Security

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's
**"Report a vulnerability"** button on this repository's Security tab
(private vulnerability reporting must be enabled in the repository settings).
Do not open a public issue. Include steps to reproduce and the affected
commit.

## Security model

BackfillLab deliberately runs destructive and failure-inducing database
operations, so its first security property is **where** it runs them:

- **Disposable databases only.** BackfillLab and its tests operate only on
  databases they provisioned for the current run
  ([ADR 0007](docs/architecture/decisions/0007-disposable-databases-only.md)).
  No code path reads a connection string from the environment by default.
- **No real data or credentials.** Tests and fixtures use synthetic data
  (`example.test` addresses). The only credentials in the repository are the
  throwaway defaults of the ephemeral Testcontainers PostgreSQL container
  used by BackfillLab's own tests, which is destroyed after each run.
- **Random per-run credentials.** Docker publishes a container's port on
  every network interface of the host for the duration of a run. The
  product's disposable server therefore uses a random superuser password
  and a random, unprivileged application role per run
  ([ADR 0011](docs/architecture/decisions/0011-runtime-disposable-postgresql.md)).
- **Scenario files are code.** `backfilllab run` imports each scenario
  module and runs its setup commands and backfill with your user's
  permissions, like a test runner does: run only scenarios you trust.
- **Allow-listed environment for backfills.** A backfill receives only
  connection settings for its disposable database and a short list of
  harmless variables (`PATH`, `HOME`, locale, temporary directories).
  Cloud credentials, tokens or a real `DATABASE_URL` in your shell are
  withheld unless a scenario names them in `inheritEnv`, and connection
  variables (`DATABASE_URL`, `PG*`) can never be inherited.
- **Superuser only for verification.** The backfill and setup steps run as
  an unprivileged role that owns only its database. BackfillLab's own
  verification (comparisons and invariants) connects as the disposable
  server's superuser with row-level security off, so a policy cannot hide
  rows from a check. Invariant queries, which scenarios supply, run in
  read-only transactions.
- **No configuration secrets.** Nothing in the project needs environment
  variables, so there is no `.env.example`. `.env` files are git-ignored,
  unreadable through Claude Code's file tools, and blocked by the Bash and
  file-edit hooks.

## Supply chain

See [ADR 0003](docs/architecture/decisions/0003-pnpm-and-supply-chain-policy.md).

- `pnpm-lock.yaml` is committed; CI installs with `--frozen-lockfile`.
- Versions must be at least one day old (`minimumReleaseAge`); transitive
  git/tarball dependencies are rejected; dependency install scripts fail the
  install until reviewed in `pnpm-workspace.yaml`.
- CI fails on known **high** or **critical** advisories (`pnpm audit
  --audit-level high`) and on avoidable duplicate resolutions
  (`pnpm dedupe --check`). Moderate advisories are reviewed when they appear:
  - `glob` and `minimatch` (moderate, four advisories) reach us only through
    `testcontainers > archiver`. Testcontainers is a runtime dependency
    ([ADR 0011](docs/architecture/decisions/0011-runtime-disposable-postgresql.md)),
    but `archiver` is only used to copy files into containers, which
    BackfillLab never does, and never receives untrusted patterns. Resolved
    when Testcontainers upgrades `archiver`.
- Dependabot proposes grouped updates for npm packages and GitHub Actions
  after a seven-day cooldown.
- Third-party agent skills are vendored, pinned and reviewed on update
  ([ADR 0009](docs/architecture/decisions/0009-curated-agent-skills-and-plugins.md)).

## Continuous integration

- Workflows run with `permissions: contents: read` and use no repository
  secrets. They trigger on `push` to `main` and `pull_request` (never
  `pull_request_target`), so code from forks runs without write access.
- Every action is pinned to a full commit SHA; checkout does not persist
  credentials.

## Coding-agent guardrails

[`.claude/settings.json`](.claude/settings.json) pre-approves only checks,
tests, builds and read-only git, asks before `git push`, and registers two
deterministic `PreToolUse` hooks (`.claude/hooks/`, unit-tested in
`test/unit/claude-hooks/`):

- `guard-bash.ts` blocks force-pushes, amending commits, `--no-verify`,
  `git reset --hard`, `git clean -f`, git configuration changes and shell
  commands that mention `.env` files, including inside `bash -c`, `eval` and
  compound commands. It is deliberately conservative: any `.env` token in a
  command (even in a heredoc or string) blocks it, so write such files with
  the editor tools instead.
- `guard-protected-files.ts` blocks agent edits to `.env` files,
  `pnpm-lock.yaml`, vendored skills and `skills-lock.json`, and `dist/`.

Hooks are a safety net for honest mistakes, not a sandbox: they inspect
command text and cannot stop every possible way of running a program.
