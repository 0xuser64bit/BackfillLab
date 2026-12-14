# Working in this repository as an AI agent

This guide describes _how_ to work here. _What_ the rules are lives in
[`AGENTS.md`](../../AGENTS.md); read that first.

## The loop

Every non-trivial change follows the same loop. Skipping a step is the most
common way agents produce plausible but wrong work.

1. **Understand.** Read the docs `AGENTS.md` points to for the area you are
   touching. Read the existing code and tests in that area before proposing
   anything. State the goal and the acceptance criteria in your own words.
2. **Plan.** For anything beyond a small fix, write a short plan: files to
   touch, tests to add, risks, what is explicitly out of scope. If product
   behavior is ambiguous, check the [product brief](../product/brief.md);
   if it is still ambiguous, ask instead of guessing.
3. **Test first.** Write the failing test that captures the behavior. Run it
   and confirm it fails for the right reason.
4. **Implement.** Write the minimum code that makes the test pass. Follow
   existing patterns; do not add abstractions for hypothetical futures.
5. **Verify.** Run `pnpm verify`, plus `pnpm test:integration` when database
   code or test infrastructure changed. Read the output. A command you did
   not run did not pass.
6. **Review.** Use the read-only review subagents for database and test
   changes (below). Re-read your own diff as a strict reviewer would.
7. **Commit.** One logical change per Conventional Commit, after inspecting
   the staged diff for secrets, generated files and unrelated edits.

## Choosing the right tool

| Situation | Use |
| --- | --- |
| Anything about batches, checkpoints, retries, idempotency, concurrency or invariants | Skill `backfill-domain-knowledge` |
| Writing SQL, designing schema, reasoning about locks or query plans | Skill `supabase-postgres-best-practices` (vendored) |
| Adding or changing a CLI command, option or output | Skill `adding-cli-commands` |
| Writing a test that needs PostgreSQL | Skill `writing-postgres-integration-tests` |
| Reviewing SQL, schema or database-access code | Subagent `postgres-reviewer` |
| Reviewing new or changed tests | Subagent `test-quality-reviewer` |
| Recording a decision | Copy [the ADR template](../architecture/decisions/template.md) |

Skills and subagents are loaded only when relevant; do not load them all up
front.

## Superpowers workflow skills

The [Superpowers](https://github.com/obra/superpowers) plugin (declared in
`.claude/settings.json`, see [ADR 0009](../architecture/decisions/0009-curated-agent-skills-and-plugins.md))
provides disciplined versions of the loop above. Use them at these points:

| Loop step | Superpowers skill |
| --- | --- |
| Understand / plan a new feature | `brainstorming`, then `writing-plans` |
| Test first, implement | `test-driven-development` |
| Something fails unexpectedly | `systematic-debugging` |
| Verify | `verification-before-completion` |
| Review | `requesting-code-review`, `receiving-code-review` |

Repository rules take precedence over plugin defaults:

- Design specs and plans that Superpowers writes under `docs/superpowers/`
  are committed with the change they describe. Lasting decisions still go
  into an ADR; the architecture overview stays the source of truth.
- Superpowers' branch-finishing flow offers to push or open a pull request.
  Here that always needs the user's explicit permission first.

## When to stop and ask

- The task needs a product decision listed under "Open questions" in the
  product brief.
- The change would touch a database the tests did not provision, need real
  credentials, or need network access beyond package installation and
  container image pulls.
- You would need to weaken a check (disable a lint rule, skip a test, lower
  strictness, allow an install script) to make progress.
- You are about to push, force anything, or rewrite history.
- A repository hook blocked a command. Read its reason and change approach;
  do not rephrase the command to get past the guard.

## Keeping context accurate

- If you change a convention, update `AGENTS.md` or the relevant doc in the
  same commit. Stale instructions are worse than none.
- If a decision in an ADR no longer holds, write a superseding ADR rather
  than editing the old one.
- Keep `AGENTS.md` and `CLAUDE.md` short. Put detail in `docs/` and link to
  it.
- `test/unit/repository/agent-context.test.ts` fails when a context document
  links to a missing file or a skill/subagent loses valid frontmatter. Fix
  the document; do not loosen the test.

## Anti-patterns

- Tests that cannot fail (asserting on mocks you just configured, or
  `expect(true).toBe(true)`).
- Mocking `pg` to test database behavior.
- Building a product feature "while you are in there" when the task was
  something else.
- Adding dependencies, configuration options or extension points that no
  current feature needs.
- Reporting "tests pass" from memory, or after running a different command
  than the one that matters.
- Hand-editing `pnpm-lock.yaml` or generated output in `dist/`.
