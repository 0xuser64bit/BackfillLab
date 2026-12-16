CREATE TABLE invoices (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  amount       numeric(12, 2) NOT NULL,
  amount_cents bigint
);
