-- Deleting a person never blocks on what they did in Docs.
-- Their own marks go with them: reactions, mentions of them and access requests.
-- Pages, comments, versions, files and other content stay with the person column set to null.
-- The app shows that as a deleted user.
DO $$
DECLARE
  fk record;
BEGIN
  FOR fk IN
    SELECT c.conname, c.conrelid::regclass AS tbl, a.attname, a.attnotnull
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f'
      AND c.confrelid = 'omz.people'::regclass
      AND c.confdeltype IN ('a', 'r')
      AND cardinality(c.conkey) = 1
      AND n.nspname = 'omz'
      AND t.relname LIKE 'docs\_%'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', fk.tbl, fk.conname);
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES omz.people(id) ON DELETE %s',
                   fk.tbl, fk.conname, fk.attname, CASE WHEN fk.attnotnull THEN 'CASCADE' ELSE 'SET NULL' END);
  END LOOP;
END $$;

-- A comment whose author was deleted has neither an author nor an import source.
DO $$
DECLARE
  ck record;
BEGIN
  FOR ck IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'omz.docs_comments'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%author_id IS NOT NULL%'
  LOOP
    EXECUTE format('ALTER TABLE omz.docs_comments DROP CONSTRAINT %I', ck.conname);
  END LOOP;
END $$;
