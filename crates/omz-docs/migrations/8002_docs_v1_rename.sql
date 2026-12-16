-- The v0.1 Docs tables move aside as omz.docs_v1_*, with their indexes and constraints.
-- The new schema takes the names; v0.1 content is converted from these tables, and v0.3 drops them.
DO $$
DECLARE
  t text;
  r record;
BEGIN
  FOREACH t IN ARRAY ARRAY['spaces', 'space_members', 'space_groups', 'pages', 'revisions', 'comments',
                           'favorites', 'recent_views', 'templates', 'attachments'] LOOP
    EXECUTE format('ALTER TABLE omz.%I RENAME TO %I', 'docs_' || t, 'docs_v1_' || t);
  END LOOP;
  -- Renaming a primary key or unique constraint renames its index too, so constraints go first.
  FOR r IN SELECT c.conname, k.relname
           FROM pg_constraint c
           JOIN pg_class k ON k.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = k.relnamespace
           WHERE n.nspname = 'omz' AND k.relname LIKE 'docs\_v1\_%'
             AND c.conname LIKE 'docs\_%' AND c.conname NOT LIKE 'docs\_v1\_%' LOOP
    EXECUTE format('ALTER TABLE omz.%I RENAME CONSTRAINT %I TO %I', r.relname, r.conname,
                   'docs_v1_' || substr(r.conname, 6));
  END LOOP;
  FOR r IN SELECT i.relname
           FROM pg_index x
           JOIN pg_class i ON i.oid = x.indexrelid
           JOIN pg_class k ON k.oid = x.indrelid
           JOIN pg_namespace n ON n.oid = i.relnamespace
           WHERE n.nspname = 'omz' AND k.relname LIKE 'docs\_v1\_%'
             AND i.relname LIKE 'docs\_%' AND i.relname NOT LIKE 'docs\_v1\_%' LOOP
    EXECUTE format('ALTER INDEX omz.%I RENAME TO %I', r.relname, 'docs_v1_' || substr(r.relname, 6));
  END LOOP;
END $$;
