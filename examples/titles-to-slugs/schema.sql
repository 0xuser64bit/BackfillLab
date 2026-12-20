-- Filling the slug column of articles, derived from each article's title.
CREATE TABLE articles (
  id    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text NOT NULL,
  slug  text
);
