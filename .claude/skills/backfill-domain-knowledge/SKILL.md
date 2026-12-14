---
name: backfill-domain-knowledge
description: BackfillLab's domain vocabulary and semantics. Use when designing, implementing, reviewing or testing anything about backfills - batches, cursors, checkpoints, interruptions, retries, idempotency, concurrent writes, integrity invariants, disposable database safety, or how pass/fail verdicts are decided.
---

# Backfill domain knowledge

Shared vocabulary for BackfillLab. Use these terms exactly, in code, tests
and docs. This skill explains concepts; the canonical decisions live in:

- `docs/product/brief.md`: purpose, users, scope, open questions
- `docs/architecture/decisions/0007-disposable-databases-only.md`
- `docs/architecture/decisions/0008-deterministic-verification-is-authoritative.md`
- `docs/development/testing.md`: how to test against real PostgreSQL

## Vocabulary

| Term | Meaning in BackfillLab |
| --- | --- |
| Backfill | A process that rewrites existing rows to a new shape or rule while the database may stay in use. The user's script, not ours. |
| Batch | A bounded set of rows processed and committed as one unit, usually one transaction. |
| Cursor (batch key) | The unique, ordered key that selects the next batch (keyset pagination: `WHERE id > $last ORDER BY id LIMIT n`). `OFFSET` is not a cursor. |
| Checkpoint | Durable record of progress (for example the last committed cursor) that decides where a resumed run restarts. |
| Interruption | The backfill stops at an arbitrary point: crash, kill, lost connection, timeout. |
| Retry | Re-running a batch or a whole run after a failure. |
| Idempotent | Running a batch twice leaves the same final state as running it once. |
| Concurrent write | Application traffic changing the same tables while the backfill runs. |
| Invariant | A deterministic predicate over database state that must hold, e.g. "no row has `new_col IS NULL` while `old_col IS NOT NULL`". |
| Verification | Evaluating invariants and execution facts to produce a verdict. |
| Scenario | (Planned) Schema, seed data, faults, invariants and a random seed: everything needed to reproduce a run. |
| Fault injection | (Planned) A deliberate interruption or error at a named point in a run. |
| Disposable database | A database BackfillLab provisioned for this run and will destroy. The only kind it may touch. |

## Semantics that matter

### Checkpoints and interruption points

A run can stop at any of these points. Each needs its own test:

1. between batches;
2. mid-batch, before `COMMIT` (PostgreSQL rolls back: no partial batch);
3. after the batch commits but before the checkpoint is written;
4. while writing the checkpoint.

If the checkpoint is written **in the same transaction** as the batch, points
3 and 4 cannot diverge: progress and effects commit together. If it is
written **separately**, point 3 makes the next run repeat the batch, so the
batch **must be idempotent**. This is at-least-once execution.

### Idempotency and retries

- Prefer statements that are naturally idempotent: guarded updates
  (`UPDATE ... SET new_col = f(old_col) WHERE new_col IS NULL`), upserts
  (`INSERT ... ON CONFLICT`), and deterministic computations.
- Non-idempotent shapes: increments (`x = x + 1`), appends, `INSERT` without
  a conflict target, anything depending on `now()` or random values.
- A retry must not double-apply. Test by running the same batch twice and
  asserting the state equals running it once.

### Concurrent writes

- **Lost update:** the backfill reads a value, the application changes it,
  the backfill writes a value computed from the stale read. Compute inside a
  single SQL statement, or lock rows (`SELECT ... FOR UPDATE`), or re-check
  in the `WHERE` clause.
- **Missed rows:** rows inserted behind the cursor after their batch ran are
  never visited. The application must write the new shape (dual write), or
  the backfill needs a final sweep.
- **Deleted rows:** a row deleted mid-run must not be resurrected.
- **Locking:** long transactions and broad locks block application traffic;
  keep batches small, take row locks in a consistent order, set
  `lock_timeout`.

### Integrity and verification

- Invariants are SQL or code evaluated against the final database state, plus
  facts observed during the run (exit status, retries, rows touched).
- Typical invariants: no remaining unmigrated rows, row counts and sums
  preserved, foreign keys and uniqueness intact, no rows changed outside the
  target set.
- A verification suite must be able to fail: include a deliberately broken
  backfill in tests and prove it is caught.

### Deterministic verification vs AI suggestions

The verdict comes only from deterministic checks with recorded seeds (ADR
0008). AI-generated output (suggested invariants, failure explanations) is
labelled as a suggestion, kept apart from verified results, and never
changes a verdict. A suggestion becomes a check only when a human writes it
as a deterministic assertion.

### Disposable database safety

BackfillLab only touches databases it provisioned for the run (ADR 0007).
Never accept an arbitrary connection string as a target for destructive work,
never read one from the environment by default, and make destructive helpers
fail closed when the target is not one they created.

## Related PostgreSQL guidance

The `supabase-postgres-best-practices` skill covers the underlying
PostgreSQL techniques. The most relevant references for backfills:
`lock-short-transactions`, `data-pagination` (keyset cursors),
`lock-deadlock-prevention`, `lock-skip-locked`, `data-upsert` and
`data-batch-inserts`.
