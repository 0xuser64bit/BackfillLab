# ADR 0010: Least-privilege CI and deterministic agent guardrails

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

Every change, whether written by a human or an agent, must pass the same
checks before it lands. Agents also run shell commands and edit files
locally, where a single mistaken command (force-push, `reset --hard`,
reading an environment file) can destroy work or leak secrets. Hooks that
run expensive checks after every edit slow agents down without adding
safety.

## Decision

- **GitHub Actions** runs three parallel jobs on pushes to `main` and on pull
  requests: checks (format, lint, typecheck, unit tests, build, CLI smoke
  test), PostgreSQL integration tests, and dependency hygiene (`pnpm dedupe
  --check`, `pnpm audit --audit-level high`).
- Workflows use `permissions: contents: read`, no secrets, no
  `pull_request_target`, SHA-pinned actions and `persist-credentials: false`,
  and run on a pinned runner image (`ubuntu-24.04`). Dependabot keeps pins
  current.
- **Claude Code hooks** are limited to two `PreToolUse` guards that enforce
  rules this repository already states (git history safety, protected and
  secret files). They are TypeScript files run by Node.js, unit-tested, take
  about 0.1 s, and fail closed on internal errors.
- No hook runs formatters, tests or builds automatically. Agents run
  `pnpm verify` deliberately before committing, as humans do.

## Consequences

- A red CI run means a real problem in format, types, tests, build or a
  known high-severity advisory; integration failures are visible separately.
- A newly published high or critical advisory can fail CI on an unrelated
  change. That is intended: it must be triaged (upgrade, override or
  documented exception) before more changes land.
- The Bash guard is conservative and produces false positives: any token
  naming an environment file blocks the whole command, including heredoc
  bodies used to write documentation. Agents write files with the editor
  tools instead; humans are not affected.

## Alternatives considered

- **Post-edit hooks running format/lint/tests:** noisy and slow, and they
  rewrite files behind the agent's back.
- **Permission deny rules only:** they match command text literally and
  miss `git -C . push --force` or `bash -c "..."`; the guards parse commands.
- **Parsing heredocs as data to avoid false positives:** a heredoc can be a
  script (`bash <<EOF`), so skipping it would open an easy bypass.
- **Default `GITHUB_TOKEN` permissions and tag-pinned actions:** broader
  blast radius if an action or dependency is compromised.
