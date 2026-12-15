-- 3,000 users with mixed-case emails and stray whitespace (synthetic).
INSERT INTO users (email)
SELECT format(' %s.User%s@Example.TEST ', substr(md5(random()::text), 1, 5), n)
  FROM generate_series(1, 3000) AS n;
