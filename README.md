# BackfillLab

**Find out what your PostgreSQL backfill does when it is interrupted, before
production does.**

BackfillLab runs your backfill script, unmodified, against disposable
PostgreSQL databases. It kills it, drops its connections and reruns it at
exact commit boundaries, then checks that every interrupted run ends in the
same state as an uninterrupted one. Every failure comes with the rows that
differ, a likely cause and a one-line command that reproduces it.

**[backfilllab.vercel.app](https://backfilllab.vercel.app)** · [an example
HTML report](https://backfilllab.vercel.app/report) from a real run of the
[examples](examples/README.md)

[![The HTML report for a backfill that saves its checkpoint in a separate transaction: an ambiguous commit at commit 3 makes it redo a batch, and the row diff shows prices multiplied by 100 twice](docs/images/report.png)](https://backfilllab.vercel.app/report)

The same run in the terminal (abridged):

```text
✗ FAIL  prices-to-cents (in place, separate checkpoint)  examples/prices-to-cents/in-place.scenario.ts · 10 trials · 885ms
    ✓ clean                 clean run: 18 commits, 2009 rows written
    ✓ crash@2               process killed after commit 2, 1 restart
    ✗ ambiguous-commit@3    connections dropped after commit 3, 1 restart
                            the final state differs from the clean run in 1 table (public.products)
                            invariant "prices are plausible (at most $1,000.00 in cents)" failed: 246 rows violate it
    ✗ statement-timeout@14  statement cancelled by statement timeout at commit 14, 1 restart
                            the final state differs from the clean run in 1 table (public.products)
    ✓ connection-loss@17    connections dropped before commit 17, 1 restart
    ✓ rerun                 second run on the finished result: 2 commits
    …

  ambiguous-commit@3
    fault struck on:
      UPDATE products SET price = price * 100 WHERE id = ANY($1)
    public.products: 250 rows changed (250 changed differently)
      id=1  changed  price: expected 12760.00, got 1276000.00 (originally 127.60)

  Likely causes
    ● Work is applied twice after a restart (ambiguous-commit@3, statement-timeout@14, statement-timeout@18)
      Rows hold values that neither the clean run nor the original data had:
      after an interruption, the backfill redid work that had already committed.
      Save progress in the same transaction as each batch, or make each change
      conditional so applying it again does nothing (for example UPDATE ...
      WHERE price_cents IS NULL).

  Reproduce  backfilllab run examples/prices-to-cents/in-place.scenario.ts --seed 7 --trial ambiguous-commit@3
```

## Why

A backfill rewrites existing rows in batches while the application keeps
running. It passes review and works on staging, and then it gets
interrupted in production: a deploy restarts the pod, the connection drops,
or a `COMMIT` times out after it already succeeded. Bugs like these only
show up when that happens:

| What happens | What breaks |
| --- | --- |
| The process dies between a batch and its checkpoint | Work is applied twice on restart (prices × 100 × 100) |
| The connection drops during `COMMIT` that succeeded | The client retries a batch that already committed |
| The connection drops before `COMMIT` | Progress was saved, but the batch was rolled back |
| A statement times out inside a batch | The script catches the error, moves on and exits 0, leaving that batch undone |
| The backfill is run again after finishing | It is not idempotent and changes data again |
| The application writes while the backfill runs | Read-modify-write loses the application's updates |
| `OFFSET` pagination over rows being changed | Rows are skipped even without any interruption |
| The whole table is locked and rewritten in one transaction | Application writes queue behind the lock, and there is no commit boundary to restart from |

Unit tests rarely catch these, because they need a real database, a real
process and an interruption at exactly the wrong moment. BackfillLab makes
that moment reproducible.

## How it works

1. **Build the "before" database** from your schema and seed (SQL files or
   your migration tool), with a fixed seed, then freeze it as a template.
2. **Run the backfill twice without faults.** The first run is the expected
   result; the second tells apart columns that legitimately differ between
   runs (timestamps, random values) from real differences.
3. **Run trials, each on its own copy of the template**, with the backfill
   connected through a PostgreSQL wire-protocol proxy that counts commits:
   - **fault trials** strike at a chosen commit: `crash` (SIGKILL after the
     commit is durable), `ambiguous-commit` (connections dropped after the
     commit, before the client hears back), `connection-loss` (dropped just
     before the commit), `statement-timeout` or `lock-timeout` (the batch's
     first write fails with PostgreSQL's own error). The backfill is then
     restarted, as your job runner would;
   - **rerun** runs the finished backfill again: nothing should change;
   - **concurrent** runs application statements alongside the backfill.
4. **Verify each trial deterministically:** compare each fault and rerun
   trial's tables with the clean run, check your invariants, and enforce
   limits (rows per commit, transaction duration, blocking locks).
   Application statements that fail during the concurrent trial fail it
   too. An AI or heuristic never decides a verdict; rule-based hints only
   suggest a likely cause.
5. **Report** in the terminal, plus JSON, self-contained HTML, JUnit XML and
   a Markdown summary. Every failing trial has a reproduce command in the
   JSON and HTML reports, and the terminal and Markdown summary print one
   for the first failing trial of each scenario; the seed fixes the data and
   the fault plan, so the same trial runs on the same data and fault.

Fault positions are chosen from the seed, starting with the commits where
bugs cluster: the first, the last and the middle one. `--exhaustive` tries
every kind at every commit.

## Quick start

Requirements: **Node.js 26** or later and **Docker** (BackfillLab starts a
throwaway `postgres` container and removes it afterwards).

BackfillLab is not published to npm yet. Run it from a clone:

```bash
git clone https://github.com/0xuser64bit/BackfillLab.git
cd BackfillLab
pnpm install --frozen-lockfile
pnpm dev doctor          # checks Node.js and that Docker can start PostgreSQL
pnpm dev run examples    # 14 scenarios, 124 trials, about 12 seconds
```

The last command exits with code 1 on purpose: each example comes in a
broken and a fixed version, so seven scenarios fail and seven pass. Add
`--html report.html` to open the result in a browser.

To use it on your own project, install the packaged CLI from the
[v1.0.0 release](https://github.com/0xuser64bit/BackfillLab/releases/tag/v1.0.0)
as a dev dependency, with `pg`, which the example backfill uses:

```bash
cd your-project
npm install --save-dev https://github.com/0xuser64bit/BackfillLab/releases/download/v1.0.0/backfilllab-1.0.0.tgz pg
npx backfilllab init                         # writes backfills/example.scenario.mts
npx backfilllab run backfills
```

## Write a scenario

A scenario is a TypeScript (or JavaScript) module named `*.scenario.ts`. It
says how to build the database, which command to run and what must be true
afterwards:

```ts
import type { ScenarioDefinition } from "backfilllab";

export default {
  description: "Fill users.email_lower in batches, safely resumable.",
  schema: "schema.sql",            // or your migration tool: { command: "npx prisma migrate deploy" }
  seed: "seed.sql",                // runs after setseed(), so random() is reproducible
  backfill: { command: ["node", "backfill.mjs"], env: { BATCH_SIZE: "500" } },
  invariants: [
    {
      name: "every email has its lowercase form",
      violations: "SELECT id FROM users WHERE email_lower IS DISTINCT FROM lower(email)",
    },
    { name: "no user is added or removed", preserved: "SELECT count(*) FROM users" },
  ],
  concurrentWrites: {
    statements: ["UPDATE users SET email = 'New' || id || '@Example.TEST', email_lower = 'new' || id || '@example.test' WHERE id = 1 + floor(random() * 5000)::int"],
  },
} satisfies ScenarioDefinition;
```

Your backfill needs no changes: it connects with `DATABASE_URL` (or the
libpq `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` variables),
which point at a disposable database. It can be written in any language.

Every option is documented in the [scenario reference](docs/guide/scenarios.md).

## Commands

| Command | What it does |
| --- | --- |
| `backfilllab run [scenarios...]` | Runs scenario files or directories (default: every `*.scenario.{ts,mts,js,mjs}` below the current directory) |
| `backfilllab init [directory]` | Writes an example scenario that passes, to copy and adapt (default: `backfills/`) |
| `backfilllab doctor [--image <image>]` | Checks Node.js, Docker and the PostgreSQL image (default `postgres:18.7-alpine`) |

Useful `run` options:

| Option | Effect |
| --- | --- |
| `--seed <n>` | Fixes the data and the fault plan (a random seed is printed otherwise) |
| `--trial <id...>` | Runs only these trials, for example `crash@7 rerun` (the clean run always runs) |
| `--trials <n>` / `--exhaustive` | Fault trials per scenario / every kind at every commit |
| `--parallel <n>` | Trials running at the same time (default: up to 4) |
| `--bail` | Stop after the first scenario that fails |
| `--image <image>` | PostgreSQL image for every scenario, for example `postgres:16-alpine` |
| `--json <file>` | Versioned JSON report (`-` for stdout) |
| `--html <file>` | Self-contained HTML report with a fault timeline and row diffs |
| `--junit <file>` / `--markdown <file>` | JUnit XML for CI test views / Markdown summary |
| `--verbose` | Shows every trial and streams the backfill's output |
| `--no-color` | Disables colors in the terminal report |

Exit codes: `0` every scenario passed, `1` a scenario failed or could not
run, `2` invalid usage, `130` interrupted (Ctrl+C). In GitHub Actions the
Markdown summary is added to the job summary automatically. See
[Running in CI](docs/guide/ci.md).

## Examples

[`examples/`](examples/README.md) holds seven realistic backfills, each as a
broken version and a fixed one. BackfillLab fails every broken one for the
reason it demonstrates and passes every fixed one:

| Example | Broken version | Caught by | Fixed version |
| --- | --- | --- | --- |
| [prices-to-cents](examples/prices-to-cents) | Checkpoint saved in a separate transaction | crash, ambiguous commit | Idempotent conversion into a new column |
| [email-normalize](examples/email-normalize) | `OFFSET` pagination over rows it changes | the clean run | Keyset pagination |
| [wallet-cents](examples/wallet-cents) | Read, convert in the app, write back | concurrent writes | Conversion inside the `UPDATE` |
| [welcome-credits](examples/welcome-credits) | Insert credits, then flag users in another transaction | crash, ambiguous commit, connection loss, statement/lock timeouts | One statement plus a unique index |
| [silent-skip](examples/silent-skip) | Swallow a failed batch statement and advance the cursor | statement timeout, lock timeout | Let the error stop the run so it restarts |
| [archive-orders](examples/archive-orders) | Copy old orders to the archive, then delete them in another transaction | crash, ambiguous commit, connection loss, statement/lock timeouts | Delete and archive in one statement |
| [titles-to-slugs](examples/titles-to-slugs) | The whole table locked, then every row updated in one transaction | limits (rows per commit, blocking locks) | Keyset batches, each its own short transaction |

## Safety

- BackfillLab only ever connects to databases it created itself, on a
  PostgreSQL container it started. There is no option to point it at an
  existing database ([ADR 0007](docs/architecture/decisions/0007-disposable-databases-only.md)).
- The backfill runs as an unprivileged role that owns only its disposable
  database, with an allow-listed environment: your shell's variables (for
  example cloud credentials) are not passed on unless a scenario lists them
  in `inheritEnv`.
- Seed data is yours to write and should be synthetic. Never copy
  production data into a scenario.

## Limitations

BackfillLab is precise about what it can see, and its reports say so:

- Faults strike at write commits it observes on the wire: a backfill whose
  writes happen inside a function called with `SELECT` cannot be
  interrupted between them, and the run fails with `SCENARIO_WRITES_NOT_SEEN`.
- Statement-error faults substitute the targeted simple query or unnamed
  extended-protocol statement. A named server-side prepared statement is
  left untouched, and the trial reports the fault as not reached.
- Only PostgreSQL is supported, in Docker. Each trial starts from a copy of
  the template database, except the rerun trial, which starts from the
  finished clean run, so scenarios should use small synthetic datasets
  (thousands of rows, not millions).
- Columns that differ between two clean runs (timestamps, random values)
  are compared only as NULL or not NULL, or excluded when even that
  differs, and listed in the report. Identity and sequence values can still
  differ after an interruption, because a rolled-back insert consumes them:
  list such columns in `compare.ignoreColumns`; when an ignored column is
  part of the primary key, the table is compared as a multiset of its other
  columns.

More in [how BackfillLab works](docs/guide/how-it-works.md).

## Development

```bash
pnpm install --frozen-lockfile
pnpm verify              # format, lint, typecheck, unit tests, build
pnpm test:integration    # real PostgreSQL via Testcontainers (Docker)
pnpm dev --help          # run the CLI from source
```

| Command | Purpose |
| --- | --- |
| `pnpm verify` | Every local check except integration tests (run before committing) |
| `pnpm dev <args>` | Run the CLI from source (Node.js type stripping, no build) |
| `pnpm build` | Compile `src/` to `dist/` |
| `pnpm test:unit` / `pnpm test:integration` | Unit tests (no Docker) / tests on a real PostgreSQL container |
| `pnpm fix` | Apply formatting, safe lint fixes and import order |

Read [AGENTS.md](AGENTS.md) before changing code. Design documents:
[product brief](docs/product/brief.md),
[architecture overview](docs/architecture/overview.md),
[decision records](docs/architecture/decisions/README.md),
[testing strategy](docs/development/testing.md) and
[security policy](SECURITY.md).

## License

[MIT](LICENSE)
