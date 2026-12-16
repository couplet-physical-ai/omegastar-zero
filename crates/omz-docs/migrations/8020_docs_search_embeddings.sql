-- Meaning-based re-ranking for docs search, when the database has pgvector (`vector`).
-- A database without it still migrates: search ranks words and title trigrams only, and nothing here needs it
-- except the embedding column and its index, which omz.docs_vector_setup() adds once the extension exists.

-- The content revision each page's embedding was made from; -1 when it has none.
ALTER TABLE omz.docs_pages ADD COLUMN embedded_rev bigint NOT NULL DEFAULT -1;

-- The pages whose embedding is behind their content, oldest edit first.
CREATE INDEX docs_pages_embed_pending_idx ON omz.docs_pages (edited_at, id)
  WHERE deleted_at IS NULL AND embedded_rev < content_rev;

-- The schema pgvector is installed in, or null without it.
CREATE FUNCTION omz.docs_vector_schema() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  RETURN (SELECT n.nspname::text FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
          WHERE e.extname = 'vector');

-- Creates pgvector when this role may, then the 1024-dimension embedding column and its HNSW index.
-- True when the column exists afterwards. The embed worker calls it again, so an extension an operator
-- installs later is picked up without a migration.
CREATE FUNCTION omz.docs_vector_setup() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  s text;
BEGIN
  IF omz.docs_vector_schema() IS NULL THEN
    BEGIN
      CREATE EXTENSION IF NOT EXISTS vector;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'pgvector is not available, docs search ranks words only: %', SQLERRM;
    END;
  END IF;
  s := omz.docs_vector_schema();
  IF s IS NULL THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                 WHERE attrelid = 'omz.docs_pages'::regclass AND attname = 'embedding' AND NOT attisdropped) THEN
    EXECUTE format('ALTER TABLE omz.docs_pages ADD COLUMN embedding %I.vector(1024)', s);
    EXECUTE format('CREATE INDEX docs_pages_embedding_idx ON omz.docs_pages USING hnsw (embedding %I.vector_cosine_ops)', s);
  END IF;
  RETURN true;
END $$;

SELECT omz.docs_vector_setup();
