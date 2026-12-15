# ADR 0014: Verify trials against a calibrated clean run, plus invariants

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

ADR 0008 makes deterministic checks the only source of a verdict and warns
that snapshot diffs are noisy. Yet the bugs BackfillLab exists to catch —
a batch applied twice after a restart, a batch skipped after an ambiguous
commit, rows lost to OFFSET pagination — are exactly "the final data is not
what a clean run produces". Asking users to write an invariant for each of
them defeats the point: they would have to know the bug to test for it.

Three sources of noise make a naive diff useless:

1. Values that legitimately differ between runs: `updated_at = now()`,
   `gen_random_uuid()`, `random()`, values that depend on row order.
2. Changes a backfill makes to the schema (a new column does not exist in
   the data before the backfill).
3. Differences that are expected because the user said so (an audit log,
   a progress table).

## Decision

A trial passes only if **both** oracles agree:

1. **Differential comparison with the clean run.** Every trial's final state
   is compared table by table with the final state of an uninterrupted
   **baseline** run of the same seed.
   - A second clean run (**calibration**) runs from the same template. A
     column whose values differ between the two clean runs is compared only
     as NULL or not NULL (so `migrated_at = now()` still proves every row
     was reached), or not at all when even that differs. A table whose row
     count, columns, primary keys or row pairing differ is excluded whole.
     Exclusions are reported, never silent.
   - Users can also exclude tables and columns explicitly (`compare`).
   - Tables are compared by fingerprint: row count plus the sums of the
     two 64-bit halves of every row's md5, an order-independent multiset
     digest computed in constant memory without sorting. Only tables whose
     fingerprint or column types differ are diffed row by row, keyed by
     primary key, or as multisets without one.
   - Each changed row is classified against the **original** seeded data:
     *not applied* (the trial still holds the original value) or *diverged*
     (it holds a value neither run produced, for example applied twice).
     Columns a database lacks read as `NULL`, so new columns compare.
   - Tables that appear only in the trial, columns the clean run lacks and
     changed column types are reported as differences.
   - Verification reads as the disposable server's superuser with pinned
     session settings (time zone, date and interval style, float digits,
     `row_security = off`), so neither row-level security nor settings the
     backfill's role changes can alter what is compared.
2. **Invariants written by the user** (`violations`, `assert`, `preserved`),
   evaluated in a read-only transaction with a statement timeout, using the
   extended protocol so a check cannot run a second statement. `preserved`
   queries are captured on the seeded template before any backfill runs,
   compared as multisets of rows, and never checked while application
   writes run concurrently.

All values are compared and reported as PostgreSQL's own text output, so
reports show exactly what is stored and type parsing cannot hide changes.

## Consequences

- Users get useful verdicts with zero invariants; invariants add the
  domain rules no clean run can express (for example "no price above
  $10,000").
- Every run costs two clean runs before the trials. Clean runs run in
  parallel, and databases are cloned from a frozen template, so the cost is
  one backfill duration in wall-clock time.
- A backfill whose result legitimately depends on timing in a way two clean
  runs do not reveal can produce false failures; the user excludes those
  columns with `compare.ignoreColumns`, and the report names them.
- Fingerprints need constant memory at any size. Row diffs hold one key and
  digest per row of a differing table in memory, so a few million rows per
  differing table is the practical ceiling; a streaming merge is not built.
- Invariants run as the superuser of a disposable, local server. They are
  the scenario author's own SQL, in a read-only transaction.
- A bug that produces the same wrong result in the clean run and every
  trial is invisible to the differential oracle. Only invariants catch it.

## Alternatives considered

- **Invariants only:** precise but requires users to anticipate each bug;
  the most common failure modes would go undetected without extra work.
- **Diff against a user-written expected state:** precise but expensive to
  author and brittle as seed data changes.
- **Cross-database comparison inside PostgreSQL** (`dblink`,
  `postgres_fdw`): avoids holding digests in memory, but needs extensions
  in the disposable server and superuser setup in every database. In-memory
  digests are simpler and fast enough at scenario scale.
- **Hashing whole tables only, no row diff:** tells that something differs
  but not what, which makes failures hard to act on.
