-- 2,500 synthetic article titles, three to five words each, picked from
-- fixed word lists (reproducible from the run's seed). Titles hold only
-- letters and single spaces, so each slug is its title lowercased with the
-- spaces turned into hyphens.
INSERT INTO articles (title)
SELECT concat_ws(' ',
         (ARRAY['Backfilling','Rebuilding','Reindexing','Migrating','Copying','Archiving'])[1 + floor(random() * 6)::int],
         (ARRAY['Orders','Accounts','Invoices','Balances','Credits','Prices'])[1 + floor(random() * 6)::int],
         (ARRAY['Overnight','In One Go','Without Batches','Before Launch','At Night','All At Once'])[1 + floor(random() * 6)::int])
  FROM generate_series(1, 2500);
