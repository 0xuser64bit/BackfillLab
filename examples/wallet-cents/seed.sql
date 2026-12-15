INSERT INTO accounts (balance)
SELECT round((random() * 1000)::numeric, 2) FROM generate_series(1, 200);
