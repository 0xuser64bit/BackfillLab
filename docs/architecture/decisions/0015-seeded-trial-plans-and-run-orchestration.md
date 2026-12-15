# ADR 0015: Seeded trial plans, clone-per-trial orchestration and restart policy

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

ADR 0012 decides how one fault is injected; ADR 0014 decides how a trial's
final state is judged. Between them sits the orchestration of a scenario:
which commits to interrupt, how often to restart the backfill, how trials
are isolated from each other, and what the run concludes when the plan
could not be carried out. These choices decide whether a passing run means
anything and whether a failing one can be reproduced.

Constraints:

- A failure must be reproducible from the report alone (`--seed`,
  `--trial`), on another machine.
- A backfill typically makes tens to thousands of commits; testing every
  kind of fault at every commit is too slow by default, but the boundaries
  where bugs cluster (first batch, last batch, checkpoint setup) must
  always be covered.
- Trials must not influence each other, and their order must not matter.
- A run that could not test anything must never be reported as a pass.

## Decision

**Seeded, anchored trial plans.** One 32-bit seed drives everything random
in a run: PostgreSQL's `setseed()` for seed data, the choice of fault
commits and the concurrent workload (which statement each worker runs, and
a `setseed()` per workload session, so its `random()` picks the same rows;
only the interleaving with the backfill varies). Random choices use a small
deterministic generator (sfc32, seeded through a string hash of the seed
and a named stream), never `Math.random`, so the same seed gives the same
plan on every platform and Node.js version. The plan always covers anchor
commits first (1, N, ⌈N/2⌉, 2 and N−1 of the clean run's N write commits),
then spends the rest of the budget (`faults.trials`, default 8) on a
shuffled sample, rotating fault kinds so each kind appears. `--exhaustive`
plans every kind at every commit. Trial ids (`crash@3`, `rerun`,
`concurrent`) are stable, so `--trial crash@3` replays exactly one trial.

**One template, one clone per trial.** Schema and seed steps run once into a
template database in one session seeded with `setseed()` and without
parallel query (so seeded values land on the same rows). The template is
then frozen. Every database a scenario uses is a `CREATE DATABASE …
TEMPLATE` copy of it: an untouched reference (the "before" state and the
values `preserved` invariants compare with), the baseline and calibration
clean runs, and each trial. The rerun trial copies the finished baseline.
Trials run in parallel (`--parallel`, default up to 4) and each copy is
dropped as soon as its trial is verified.

**Restart policy.** After a fault the backfill is started again, up to
`faults.maxRestarts` times (default 3), exactly as an operator or job
runner would: same command, same environment, plus `BACKFILLLAB_ATTEMPT`.
Before each restart BackfillLab severs the old attempt's connections and
waits until their server processes have exited (matching both process id
and database), so no transaction of the dead attempt is still open.

**What a run cannot conclude is never a pass.**

- A fault trial whose run made fewer commits than the clean run, so its
  fault never struck, is reported as `not-reached`: neither passed nor
  failed, listed in a note and shown as such in every report. It does not
  make the scenario fail.
- A backfill that never connected to the database it was given fails the
  scenario with `SCENARIO_NOT_CONNECTED` (it may have written to some other
  database).
- A backfill that changed data without any write BackfillLab can see (for
  example inside a function called with `SELECT`) fails the scenario with
  `SCENARIO_WRITES_NOT_SEEN`, since none of its commits could be
  interrupted.
- A concurrent trial whose workload never completed a statement fails.
- If a clean run exits with an error or fails a check (an invariant or a
  limit), or two clean runs end differently, no other trial runs: their
  results would only repeat that failure. A note in the report says so.

## Consequences

- Reports always print the seed and a per-trial reproduce command; CI
  failures can be replayed locally.
- Clone-per-trial makes trials independent and parallelizable, and makes
  the "before" state exact. Its cost is one `CREATE DATABASE` per trial,
  which is fast for the small synthetic datasets scenarios use but grows
  with seed data size.
- A default plan is a sample: it can miss a bug that only one interior
  commit exposes. Anchors make the most common bugs (first and last batch,
  checkpoint creation) deterministic to find; `--exhaustive` is available
  for certainty.
- A backfill whose commit count varies between runs can leave planned
  faults unreached. This is visible rather than silently passing.
- Writes made inside functions called from a plain `SELECT` cannot be
  interrupted; such scenarios fail with an explanation rather than pass.

## Alternatives considered

- **Random fault points from `Math.random`:** simple, but not reproducible
  across processes or machines, which defeats `--seed` and `--trial`.
- **Pure random sampling without anchors:** the commits where most real bugs
  live would be skipped in most runs with a small budget.
- **Reusing one database and resetting it between trials (`TRUNCATE`,
  restoring a dump):** slower to make exact (sequences, schema changes a
  backfill made, dropped objects), and impossible to run in parallel.
- **Counting an unreached fault as a pass:** reported confidence the run
  does not have; ADR 0012 already ruled it out.
- **Restarting immediately, without waiting for the dead attempt's server
  processes:** the old transaction could still commit after the new attempt
  starts, producing failures that real deployments would not see, or hiding
  ones they would.
