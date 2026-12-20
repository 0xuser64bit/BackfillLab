-- 2,000 synthetic orders placed from 2022 to 2025 in id order, each at a
-- random time within its own slot of 17.52 hours (reproducible from the
-- run's seed). Exactly the first 1,000 are older than the 2024 cutoff:
-- 1,000 slots end on it, and the random offset (at most 17 hours) keeps
-- order 1,000 more than 30 minutes before it. The intervals have no days
-- part, so the times do not depend on the session's time zone.
INSERT INTO orders (customer_id, total_cents, placed_at)
SELECT 1 + floor(random() * 300)::bigint,
       500 + floor(random() * 50000)::bigint,
       timestamptz '2022-01-01 00:00:00+00'
         + (n - 1) * interval '17 hours 31 minutes 12 seconds'
         + random() * interval '17 hours'
  FROM generate_series(1, 2000) AS n;
