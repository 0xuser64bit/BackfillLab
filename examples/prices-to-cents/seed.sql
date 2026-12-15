-- 2,000 products priced between $1.00 and $501.00 (synthetic, reproducible
-- from the run's seed).
INSERT INTO products (sku, price)
SELECT 'SKU-' || lpad(n::text, 5, '0'), round((1 + random() * 500)::numeric, 2)
  FROM generate_series(1, 2000) AS n;
