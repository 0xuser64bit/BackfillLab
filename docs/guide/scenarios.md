# Scenario reference

A scenario file is a module named `*.scenario.ts` (or `.mts`, `.js`, `.mjs`)
whose default export describes one backfill test. `backfilllab run` finds
every scenario file below the directories it is given. Paths inside a
scenario are relative to the scenario file.

Scenario files use `export`, so Node.js must load them as ES modules. In a
package whose `package.json` has no `"type": "module"` (`npm init` writes
`"type": "commonjs"`), name them `*.scenario.mts`, which is always an ES
module; `backfilllab init` does that for you.

```ts
import type { ScenarioDefinition } from "backfilllab";

export default {
  name: "users.email_lower",
  schema: ["migrations/001_users.sql", "migrations/002_email_lower.sql"],
  seed: "seed.sql",
  backfill: { command: ["node", "backfill.mjs"] },
  invariants: [{ name: "all filled", violations: "SELECT id FROM users WHERE email_lower IS NULL" }],
} satisfies ScenarioDefinition;
```

`satisfies ScenarioDefinition` (or `defineScenario({...})`) gives editor
completion; the type import is erased when Node.js loads the file. Unknown
keys and invalid values are rejected before anything runs, with the path of
each problem (for example `faults.trials: must be a whole number from 0 to
1000`).

## Top-level fields

| Field | Required | Default | Meaning |
| --- | --- | --- | --- |
| `name` | no | file name | Shown in reports. Must be unique across a run. |
| `description` | no | | One sentence shown under the name. |
| `schema` | yes | | Setup steps that create the schema. |
| `seed` | no | none | Setup steps that fill the database. |
| `backfill` | yes | | The command under test. |
| `invariants` | no | none | Checks of the final state. |
| `faults` | no | 8 trials, every kind | Interruptions to inject. |
| `rerun` | no | `true` | Run the finished backfill again and require that nothing changes. |
| `concurrentWrites` | no | none | Application traffic for an extra trial. |
| `compare` | no | | Tables and columns left out of the comparison. |
| `limits` | no | none | Rules on how the backfill uses the database. |
| `postgres.image` | no | `postgres:18.7-alpine` | Docker image of the disposable server. |

## Setup steps: `schema` and `seed`

Each is one step or a list of steps, run in order:

| Step | Meaning |
| --- | --- |
| `"schema.sql"` or `{ file: "schema.sql" }` | A SQL file |
| `{ sql: "CREATE TABLE …" }` | Inline SQL |
| `{ command: "npx prisma migrate deploy", env: { … } }` | A command, for example your migration tool |

- Steps run as the unprivileged role that owns the disposable database, so a
  step that needs superuser rights (for example `CREATE EXTENSION` of an
  untrusted extension) fails with PostgreSQL's own error.
- All SQL steps run in one session that first calls `setseed()` with the
  run's seed, so `random()` produces the same data for the same `--seed`.
  Each SQL step runs as one implicit transaction.
- Commands receive `DATABASE_URL`, the `PG*` variables and
  `BACKFILLLAB_SEED`. A command string is split like a shell would split
  words, but no shell runs it: use a list (`["sh", "-c", "…"]`) when you
  need one.
- Use synthetic data only. `example.test` addresses are a good habit.
After setup, the database is frozen as a template, and every trial starts
from a copy of it, except the `rerun` trial, which starts from the finished
clean run; seed data is identical in every trial. Values the backfill
itself generates (`now()`, `gen_random_uuid()`) differ between runs; such
columns are compared only as NULL or not NULL, or excluded entirely when
that differs too, and the report lists them.

## `backfill`

| Field | Default | Meaning |
| --- | --- | --- |
| `command` | required | `["node", "backfill.mjs"]` or a string. No shell is used. |
| `cwd` | the scenario's directory | Working directory. |
| `env` | none | Extra variables. |
| `inheritEnv` | none | Names of variables to pass through from your shell. |
| `timeoutMs` | `60000` | Longest one run of the command may take. |

The backfill must connect with `DATABASE_URL` or the libpq variables
(`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`); they point at
BackfillLab's fault-injecting proxy in front of a disposable database. It
also receives:

| Variable | Value |
| --- | --- |
| `BACKFILLLAB` | `1` |
| `BACKFILLLAB_TRIAL` | The trial: `clean`, `calibration`, `crash@3`, `rerun`, `concurrent`, … |
| `BACKFILLLAB_ATTEMPT` | `1` for the first run, `2` after the first restart, … |

Only a few variables come from your shell (`PATH`, `HOME`, user and shell
settings, locale, time zone and temporary-directory settings); anything
else, such as cloud credentials, is withheld unless you list it in
`inheritEnv`. The connection variables (`DATABASE_URL` and `PG*`) always
point at the disposable database and cannot be overridden or inherited.

The backfill passes when its last attempt exits with status 0. In a fault
trial, BackfillLab restarts it after a failed attempt, as a job runner
would, up to `faults.maxRestarts` times.

## `invariants`

Each invariant has a `name` and exactly one query. All run after every
trial, in a read-only transaction, as a superuser that bypasses row-level
security:

| Kind | Passes when |
| --- | --- |
| `violations: "SELECT …"` | The query returns no rows. Return the offending rows: the report shows the first ones. |
| `assert: "SELECT …"` | The query returns one row with one boolean column that is `true`. |
| `preserved: "SELECT …"` | The query returns the same result before and after the backfill, for example `SELECT count(*), sum(amount) FROM orders`. |

`preserved` checks are skipped in the concurrent trial, where the
application changes data. Set `skipUnderConcurrentWrites: true` to skip any
other check there too.

## `faults`

| Field | Default | Meaning |
| --- | --- | --- |
| `trials` | `8` | Fault trials to run; `0` disables them. |
| `kinds` | all five | Any of `crash`, `ambiguous-commit`, `connection-loss`, `statement-timeout`, `lock-timeout`. |
| `maxRestarts` | `3` | Restarts after a fault before the trial fails. |

Fault kinds strike relative to a write commit the proxy observes:

- `crash`: the commit is durable, then the process is killed with SIGKILL
  before it hears back.
- `ambiguous-commit`: the commit is durable, then every connection drops
  before the client hears back. The process sees an error for a commit that
  succeeded.
- `connection-loss`: every connection drops just before the commit reaches
  the server, so the transaction rolls back.
- `statement-timeout`: the transaction's first write statement fails with
  PostgreSQL's `statement_timeout` error (SQLSTATE 57014) inside the
  transaction, which rolls back. The connection stays open.
- `lock-timeout`: the same, with PostgreSQL's `lock_timeout` error
  (SQLSTATE 55P03).

The statement-error kinds substitute the targeted simple query or unnamed
extended-protocol statement with a failing statement executed by the real
server. A named server-side prepared statement is not substituted and the
fault is reported as not reached.

Positions are chosen from the seed among the clean run's commits, starting
with the first, the last and the middle one. A fault aimed at a commit that
an interrupted run never reaches is reported as **not reached**, which is
neither a pass nor a failure. `--trials` and `--exhaustive` override
`trials`.

## `concurrentWrites`

```ts
concurrentWrites: {
  statements: [
    "UPDATE accounts SET balance = balance + 1 WHERE id = 1 + floor(random() * 200)::int",
    { sql: "INSERT INTO accounts (balance) VALUES (0)", weight: 0.2 },
  ],
  workers: 2,   // connections, default 2
  pauseMs: 5,   // pause between statements of one worker, default 5
},
```

Adds a `concurrent` trial: while the backfill runs, workers execute the
statements (picked by weight, which defaults to 1) until it finishes. The
run seed fixes each worker's statement sequence and its session `random()`
sequence, so only the interleaving with the backfill varies between runs.
The trial passes when the backfill finishes, every invariant holds and the
application's statements succeed: a statement that errors (for example a
lock timeout while the backfill holds a lock) fails the trial with its
SQLSTATE and message. Workload sessions set `lock_timeout = '10s'` and
`statement_timeout = '30s'` so blocked application traffic fails instead of
stalling the run. Its final state is not compared with the clean run,
because the application changed data. Write the statements as the
application would during the migration (for example writing both the old
and the new column).

## `compare`

```ts
compare: {
  ignoreTables: ["backfill_progress"],          // or "schema.table"
  ignoreColumns: { credits: ["id", "created_at"] },
},
```

After each fault or rerun trial, every table is compared with the clean
run's final state, row by row by primary key (tables without one are
compared as multisets of rows). Columns that differ between the two clean
runs (timestamps, random values) are compared only as NULL or not NULL, or
excluded when even that differs; a table whose row count, columns, primary
key or row pairing differs between the two clean runs is excluded whole.
The report lists every exclusion. Use `ignoreTables` for bookkeeping tables
(progress, locks), and `ignoreColumns` for values an interruption can
legitimately change, such as identity or sequence values consumed by a
rolled-back insert. When a primary-key column is ignored, the table is
compared as a multiset of its other columns.

## `limits`

| Field | Fails a trial when |
| --- | --- |
| `maxRowsPerCommit: 1000` | One transaction writes more rows than this. |
| `maxTransactionDurationMs: 5000` | One transaction stays open longer than this, from its first message to commit. |
| `forbidBlockingLocks: true` | The backfill takes a lock that blocks reads or writes of a table (for example `LOCK TABLE` or most `ALTER TABLE` forms). |

Rows are counted from the row counts PostgreSQL reports for `INSERT`,
`UPDATE`, `DELETE`, `MERGE`, `COPY`, `CREATE TABLE … AS`, `CREATE
MATERIALIZED VIEW … AS` and `SELECT … INTO`. Some writes report only part
of their rows or none: a data-modifying CTE reports at most the rows of its
final statement (`WITH u AS (UPDATE … RETURNING id) SELECT count(*) FROM u`
reports none of the updated rows, and `WITH u AS (UPDATE … RETURNING id)
INSERT INTO audit SELECT count(*) FROM u` reports only the one inserted
row), and `TRUNCATE`, `CLUSTER`, `CALL`, `DO` and `REFRESH MATERIALIZED
VIEW` report none. A commit containing one has an unknown row count, and the rows reported for
it are a lower bound. `maxRowsPerCommit` still fails such a commit when its
lower bound alone is over the limit (the message says "at least"); when the
lower bound is within the limit it does not guess, and the report adds a
note saying how many of the clean run's commits it could not check. The
JSON report gives each trial's `uncountedCommits`; when it is not 0, the
totals (`rowsWritten`, `largestCommit`) include the lower bounds and are
lower bounds themselves, and the terminal says "at least". To have every
batch checked, end the statement with the write itself and keep CTEs to
reads (for example `WITH batch AS (SELECT …) UPDATE … FROM batch`), whose
row count PostgreSQL reports in full.

## Reading a result

| Verdict | Meaning |
| --- | --- |
| passed | The backfill finished, the final state matches the clean run, every invariant held, no limit was broken and (in the concurrent trial) every application statement succeeded. |
| failed | One of those checks failed; the report shows which rows differ and how. |
| not reached | The fault targeted a commit that run never made. |

A scenario passes when every trial passes or is not reached. If the clean
run itself fails a check, nothing else runs: fix that first.
