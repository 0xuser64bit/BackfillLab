-- Moving account balances from dollars (numeric) to integer cents. The
-- application already writes both columns, as it would during a migration.
CREATE TABLE accounts (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  balance       numeric(12, 2) NOT NULL,
  balance_cents bigint
);
