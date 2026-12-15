# ADR 0012: Run unmodified backfill scripts behind a fault-injecting protocol proxy

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

The product brief leaves the **script contract** open: how a backfill is
declared and invoked, and how BackfillLab observes its batches. Principle 5
says users test the backfill code they will ship, unmodified. To find the
bugs that matter (non-idempotent retries, checkpoints that drift from the
data, lost work), BackfillLab must interrupt a script at an *exact* commit
boundary and then resume it, and every such trial must be reproducible.

## Decision

- **The backfill is a command**, not a function: any process (`node
  backfill.ts`, `python backfill.py`, `psql -f backfill.sql`) that reads its
  connection settings from `DATABASE_URL` or the libpq `PG*` variables.
  BackfillLab runs it as a child process in its own process group, with a
  minimal allow-listed environment (no inherited credentials), and resumes
  it by running the same command again.
- **All of its database traffic goes through an in-process TCP proxy**
  (`src/runner/proxy.ts`) that relays the PostgreSQL v3 protocol byte for
  byte while following it (`src/runner/protocol.ts`,
  `src/runner/session.ts`):
  - a **commit** is a transaction with at least one data- or
    schema-changing statement that the server acknowledged as committed
    (`CommandComplete COMMIT` for explicit transactions, `ReadyForQuery`
    without error for implicit ones). Commits are numbered in arrival order
    across all connections and attempts;
  - SSL and GSS encryption requests are declined so the stream stays
    observable (the server is local and disposable).
- **Three fault kinds**, each placed at commit *k* of the clean run:
  - `crash`: commit *k* becomes durable, the server's acknowledgement is
    withheld, the process group is killed (`SIGKILL`) and the proxy refuses
    all traffic until the next attempt. For a process that keeps its
    progress in the database, every crash point between commit *k* and
    commit *k+1* leaves the same state, so these points cover all of them.
  - `ambiguous-commit`: commit *k* becomes durable, then every connection is
    severed before the client hears back. The process survives and sees an
    error for a COMMIT that succeeded: the classic double-apply trap for
    in-process retry logic.
  - `connection-loss`: every connection is severed just before the
    statement that made commit *k* durable in the clean run reaches the
    server (matched by its normalized SQL once *k-1* commits happened), so
    the transaction rolls back. The process survives and sees an error.
- After a fault, a process that exits unsuccessfully (or was killed) is
  restarted, up to a bounded number of restarts.

## Consequences

- Works for any language and driver that speaks the PostgreSQL protocol,
  with zero changes to the script.
- Fault placement is deterministic for deterministic scripts: the clean run
  defines what "commit *k*" and its trigger statement are. When a trial's
  run diverges and the fault point is never reached, the trial is reported
  as inconclusive, never as a pass or a fail.
- Drivers that act on `CommandComplete` before `ReadyForQuery` (libpq
  pipeline mode) may learn of a commit that an `ambiguous-commit` fault
  meant to hide. Mainstream drivers wait for `ReadyForQuery`.
- TLS between the script and the disposable server is not supported, and
  scripts must not require it.
- Progress kept outside the database (local files) is outside the model.
- Killing a process group is POSIX behavior; on Windows only the direct
  child process is killed.

## Alternatives considered

- **A function contract (`export default async (pool) => {...}`)** run
  in-process: fault injection would require wrapping the user's client,
  misses raw SQL and other drivers, cannot simulate a real crash, and forces
  a code shape onto the user.
- **Killing connections from the side with `pg_terminate_backend`** at
  timed moments: not tied to commit boundaries, so not reproducible.
- **An external network fault proxy (Toxiproxy):** another service to run,
  and it sees bytes, not commits, so it cannot target "right after commit
  *k*".
- **Server-side hooks (triggers, `pg_stat_statements`, log parsing):**
  observe statements but cannot withhold an acknowledgement.
