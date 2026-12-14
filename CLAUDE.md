# CLAUDE.md

@AGENTS.md

## Claude Code specifics

- **Workflow:** follow [docs/ai/agent-workflow.md](docs/ai/agent-workflow.md)
  (understand → plan → test first → implement → verify → review → commit).
- **Project skills** (`.claude/skills/`, loaded on demand):
  `adding-cli-commands`, `writing-postgres-integration-tests`.
- **Read-only review subagents** (`.claude/agents/`): run `postgres-reviewer`
  on SQL or database changes and `test-quality-reviewer` on new or changed
  tests before committing; address or explicitly answer every finding.
- **Permissions** (`.claude/settings.json`): only check, test and build
  commands and read-only git are pre-approved; `git push` always asks;
  `.env` files are unreadable. Personal overrides belong in the git-ignored
  `.claude/settings.local.json`.
