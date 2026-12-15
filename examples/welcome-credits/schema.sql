-- Granting a one-time welcome credit to every existing user.
CREATE TABLE users (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name            text NOT NULL,
  credit_granted  boolean NOT NULL DEFAULT false
);

CREATE TABLE credits (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     bigint NOT NULL REFERENCES users (id),
  amount      integer NOT NULL,
  reason      text NOT NULL
);
