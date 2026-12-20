# Examples

Seven realistic backfills, each written twice: once with a bug that only
shows up under interruption, retries, server-side errors, concurrent
traffic or the limits a production database sets, and once fixed. Run them
all (about 12 seconds once the PostgreSQL image is pulled):

```bash
pnpm dev run examples --seed 7 --html report.html
```

Seven scenarios fail and seven pass. That is the point: each broken version
fails for the reason it demonstrates, and the report says which rows went
wrong and why.

| Directory | Broken version | What BackfillLab shows | Fixed version |
| --- | --- | --- | --- |
| [`prices-to-cents`](prices-to-cents) | `in-place`: multiplies `price` by 100 per batch and saves its checkpoint in a separate transaction. | After a crash or an ambiguous commit between a batch and its checkpoint, the batch runs again: prices end up × 10,000. | `new-column`: writes `price_cents` only `WHERE price_cents IS NULL`, so redoing a batch changes nothing. |
| [`email-normalize`](email-normalize) | `offset-pages`: pages with `OFFSET` through rows `WHERE email_normalized IS NULL`, which it is changing. | Even the clean run skips rows: every page it fixes shrinks the set the next `OFFSET` counts in. Nothing else runs until that is fixed. | `keyset`: pages by `id > last_id`, which does not move as rows change. |
| [`wallet-cents`](wallet-cents) | `read-modify-write`: reads balances, converts them in the application and writes them back. | Survives every interruption, but with application writes running at the same time it writes cents computed from a balance read before a deposit: the deposit never reaches `balance_cents`. | `in-database`: computes `balance_cents` inside the `UPDATE`, under the row lock. |
| [`welcome-credits`](welcome-credits) | `flag-after-insert`: inserts a welcome credit per user, then marks the users as credited in a second transaction. | An interruption between the two transactions gives users a second credit on restart. | `one-transaction`: inserts and flags in one statement, with a unique index as a second line of defense. |
| [`silent-skip`](silent-skip) | `swallow-errors`: converts invoice amounts in batches, logs a failed batch statement and moves the cursor past it. | A dropped connection would kill the next query, so only a statement or lock timeout shows the bug: the process exits 0 and never restarts, leaving the failed batch's rows unconverted. | `propagate-errors`: lets a failed batch stop the process so the job runner restarts it; each batch selects only rows that still need converting. |
| [`archive-orders`](archive-orders) | `copy-then-delete`: copies a batch of old orders into `orders_archive`, then deletes it from `orders` in a second transaction. | An interruption between the two leaves the batch both live and archived. Every restart copies it again and stops on the archive's primary key, so the job never finishes. | `move-in-one-statement`: deletes a batch and inserts exactly the deleted rows into the archive in one statement (`WITH moved AS (DELETE … RETURNING …) INSERT …`). |
| [`titles-to-slugs`](titles-to-slugs) | `lock-then-update`: locks `articles` in exclusive mode "so nobody changes rows meanwhile", then writes every slug in one `UPDATE` inside that one transaction. | The data comes out exactly right, so staging shows nothing: every invariant holds and only the limits fail. One commit writes all 2,500 rows, and the table lock makes every application write wait for the whole run. | `batched-updates`: keyset batches by `id` of 250 rows, each `UPDATE` its own short transaction, computing the slug in the database. Restarts and reruns select only rows whose `slug` is still `NULL`. |

Each directory has a shared `schema.sql` and `seed.sql` (synthetic data
only), two `*.scenario.ts` files and the two backfills, plain Node.js
scripts that use [`pg`](https://node-postgres.com) and connect with
`DATABASE_URL`. Nothing in them knows about BackfillLab.

To see one failure in detail, run the reproduce command a report prints,
for example:

```bash
pnpm dev run examples/prices-to-cents/in-place.scenario.ts --seed 7 --trial crash@7 --verbose
```
