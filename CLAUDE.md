# CLAUDE.md

@AGENTS.md

## Claude Code specifics

- **Workflow:** follow [docs/ai/agent-workflow.md](docs/ai/agent-workflow.md)
  (understand → plan → test first → implement → verify → review → commit).
- **Superpowers plugin** (declared in `.claude/settings.json`): use its
  `brainstorming`, `writing-plans`, `test-driven-development`,
  `systematic-debugging`, `verification-before-completion` and code-review
  skills as mapped in the workflow guide. Repository rules win on conflict.
- **Project skills** (`.claude/skills/`, loaded on demand):
  `backfill-domain-knowledge`, `adding-cli-commands`,
  `writing-postgres-integration-tests`, and the vendored
  `supabase-postgres-best-practices` (pinned in `skills-lock.json`).
- **Read-only review subagents** (`.claude/agents/`): run `postgres-reviewer`
  on SQL or database changes and `test-quality-reviewer` on new or changed
  tests before committing; address or explicitly answer every finding.
- **Permissions** (`.claude/settings.json`): only check, test and build
  commands and read-only git are pre-approved; `git push` always asks;
  `.env` files are unreadable. Personal overrides belong in the git-ignored
  `.claude/settings.local.json`.
- **Hooks** (`.claude/hooks/`): `PreToolUse` guards block history-rewriting
  git commands, git config changes, shell access to environment files, and
  edits to generated or vendored files. When blocked, read the reason and
  change approach (for example, write files with the editor tools instead of
  shell heredocs); never work around a guard. See [SECURITY.md](SECURITY.md).
