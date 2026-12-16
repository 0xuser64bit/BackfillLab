# ADR 0017: Statement-error faults by substituting a failing statement

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

ADR 0012 injects three faults at commit boundaries by severing the
connection or killing the process. Those cover crashes and lost
connections, but not the other common production interruption: a statement
inside a batch fails with a PostgreSQL error while the connection stays
alive. A statement timeout (`statement_timeout`, SQLSTATE 57014) or a lock
timeout (`lock_timeout`, SQLSTATE 55P03) aborts the transaction, and a
script that catches and ignores the error can silently skip work and exit
0, so the job runner never restarts it. A connection drop kills the next
query and masks that bug.

A fault must still strike at a chosen commit boundary, be reproducible from
the seed, and leave the server and client in the exact protocol state a real
server error produces. Simulating the error in the proxy would require
emulating PostgreSQL's aborted-transaction state (extended-protocol
synchronization, subsequent errors, `ROLLBACK`, savepoints), which is
fragile and easy to get subtly wrong.

## Decision

Add two fault kinds, `statement-timeout` and `lock-timeout`, that make the
transaction's first write statement fail on the real server with the
matching SQLSTATE and message.

- The clean run records each transaction's first write statement
  (`firstWrite`) alongside the commit trigger already recorded for
  `connection-loss`. A fault trial targets the first write of the
  transaction that committed at the chosen commit, so the error strikes
  inside the batch rather than on `COMMIT`.
- When the client sends that statement, the proxy replaces it on the wire
  with a small `DO` block that raises the desired SQLSTATE and message.
  The server executes the replacement inside whatever transaction the
  client opened, so PostgreSQL itself returns the `ErrorResponse`, aborts
  the transaction, rejects later statements in it, and turns `COMMIT` into
  `ROLLBACK`. Whatever client or driver is used sees ordinary server
  behavior.
- The substitution works for simple `Query` messages and for unnamed
  extended-protocol `Parse` messages (what most drivers, including `pg`,
  send for parameterized queries). A substituted `Parse` has no parameter
  type OIDs, so the following `Bind` message is rewritten to supply no
  parameters. Named server-side prepared statements are not substituted:
  rewriting their stored SQL would make every later execution fail even
  after the fault fired. If the target was a named statement, the fault
  does not strike and the trial is reported as **not reached**.
- The two new kinds keep the connection alive. `crash`, `ambiguous-commit`
  and `connection-loss` keep their existing behavior.

## Consequences

- Scripts are tested against real PostgreSQL error responses mid-batch,
  including their error handling, retry loops and in-process catch blocks.
- A swallowed statement error is now observable end to end: the example
  `examples/silent-skip` fails only under these faults, because the broken
  script logs a failed batch, advances its cursor and exits 0.
- The proxy rewrites protocol messages only for the single targeted
  statement; everything else is still relayed byte for byte.
- Named prepared statements executed from a previously named `Parse` do not
  trigger statement-error faults. The trial reports the fault as not
  reached rather than silently passing or altering later executions.
- Drivers using libpq pipeline mode have the same caveat as ADR 0012: the
  commit count used to match the trigger relies on responses being observed
  in order.

## Alternatives considered

- **Emulate the error response in the proxy** and roll back the upstream
  connection: requires reimplementing PostgreSQL's failed-transaction and
  extended-protocol state machine, and can desynchronize from the server.
- **Kill the backend with `pg_cancel_backend`** while the statement runs:
  timing-dependent, gives no guaranteed SQLSTATE, and races short
  statements.
- **Abort the connection instead of failing the statement:** indistinguishable
  from `connection-loss` for much client code and misses scripts that swallow
  statement errors while the connection stays up.
- **Rewrite the client's SQL in place or inject a temporary trigger:**
  changes the schema or query semantics under test, contradicts the
  unmodified-script contract, and can leak into later statements.
