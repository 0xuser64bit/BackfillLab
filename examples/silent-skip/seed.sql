-- 1,200 invoices with synthetic amounts (reproducible from the run's seed).
INSERT INTO invoices (amount)
SELECT round((1 + random() * 500)::numeric, 2)
  FROM generate_series(1, 1200) AS n;
