INSERT INTO users (name)
SELECT 'user ' || n FROM generate_series(1, 1500) AS n;
