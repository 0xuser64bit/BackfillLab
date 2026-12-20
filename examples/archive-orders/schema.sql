-- Moving orders placed before 2024 out of the live table into an archive.
CREATE TABLE orders (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id  bigint NOT NULL,
  total_cents  bigint NOT NULL,
  placed_at    timestamptz NOT NULL
);

-- An archived order keeps its id, which stays its primary key here: an
-- order can be archived only once.
CREATE TABLE orders_archive (
  id           bigint PRIMARY KEY,
  customer_id  bigint NOT NULL,
  total_cents  bigint NOT NULL,
  placed_at    timestamptz NOT NULL
);
