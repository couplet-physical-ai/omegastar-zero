-- Where imported records came from, retired page ids and list-cursor keys.

-- Re-runs upsert by (source, source_kind, source_id).
-- pending_hash is the payload of the update in flight on a page mapping.
-- pending_at is its lease start, by the database clock.
-- The next post of that payload resumes a lapsed or released lease.
CREATE TABLE omz.docs_import_map (
  source          text NOT NULL CHECK (source ~ '^[a-z][a-z0-9_-]{0,31}$'),
  source_kind     text NOT NULL CHECK (source_kind IN ('space', 'page', 'attachment', 'comment')),
  source_id       text NOT NULL CHECK (char_length(source_id) BETWEEN 1 AND 200),
  source_version  integer,
  target_id       uuid NOT NULL,
  payload_hash    text,
  state_hash      text,
  pending_hash    text,
  pending_at      timestamptz,
  imported_at     timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, source_kind, source_id)
);
CREATE TRIGGER docs_import_map_touch BEFORE UPDATE ON omz.docs_import_map
  FOR EACH ROW EXECUTE FUNCTION omz.docs_touch_updated_at();
CREATE INDEX docs_import_map_target_idx ON omz.docs_import_map (target_id);

-- A purged page's imported comments and attachments come back on a re-import: their map rows go with their rows.
-- Page and space map rows stay: a page's row is the tombstone that stops a re-import from bringing it back.
CREATE FUNCTION omz.docs_forget_imported_attachment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM omz.docs_import_map WHERE source_kind = 'attachment' AND target_id = OLD.id;
  RETURN NULL;
END $$;

-- A comment a person deleted (a tombstone) keeps its map row, so no re-import resurrects it; so does any comment
-- removed while its page lives on. The page purge's cascade runs after the page row is gone.
CREATE FUNCTION omz.docs_forget_imported_comment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM omz.docs_pages WHERE id = OLD.page_id) THEN
    DELETE FROM omz.docs_import_map WHERE source_kind = 'comment' AND target_id = OLD.id;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER docs_page_attachments_forget_import AFTER DELETE ON omz.docs_page_attachments
  FOR EACH ROW EXECUTE FUNCTION omz.docs_forget_imported_attachment();
CREATE TRIGGER docs_comments_forget_import AFTER DELETE ON omz.docs_comments
  FOR EACH ROW EXECUTE FUNCTION omz.docs_forget_imported_comment();

-- Ids of pages deleted forever: never handed out again, so a stale link or retried import cannot land on a stranger.
CREATE TABLE omz.docs_purged_page_ids (
  id         uuid PRIMARY KEY,
  purged_at  timestamptz NOT NULL DEFAULT now()
);

-- Server-made secrets that seal list cursors; the ChaCha20-Poly1305 keys are derived from them.
-- A newer row of the same name rotates: sealing uses the newest, opening the id a cursor names.
-- Servers only read this table.
CREATE TABLE omz.docs_cursor_keys (
  id          smallint PRIMARY KEY CHECK (id > 0),
  name        text NOT NULL CHECK (name ~ '^[a-z][a-z0-9-]{0,31}$'),
  key         bytea NOT NULL CHECK (length(key) = 32),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX docs_cursor_keys_name_idx ON omz.docs_cursor_keys (name, id DESC);

-- 32 bytes (244 random bits from gen_random_uuid), made here so a GET never writes the key on first use.
INSERT INTO omz.docs_cursor_keys (id, name, key)
VALUES (1, 'label-list', decode(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'hex'));
