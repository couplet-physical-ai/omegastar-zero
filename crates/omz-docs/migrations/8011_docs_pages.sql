-- Pages and their Yjs documents.

-- One row per page. content_* are derived from the Yjs document (page_state plus page_updates) by the server.
-- Writes made through an agent (MCP) set via_agent; api_key_id names the key a write came with.
CREATE TABLE omz.docs_pages (
  id                  uuid PRIMARY KEY DEFAULT omz.docs_uuid_v7(),
  space_id            uuid NOT NULL REFERENCES omz.docs_spaces(id) ON DELETE CASCADE,
  parent_id           uuid REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  position            text COLLATE "C" NOT NULL CHECK (position ~ '^[0-9A-Za-z]{1,128}$'),
  title               text NOT NULL DEFAULT '' CHECK (char_length(title) <= 500),
  icon                text CHECK (char_length(icon) BETWEEN 1 AND 64),
  cover_blob_id       uuid,
  cover_position      real NOT NULL DEFAULT 0.5 CHECK (cover_position BETWEEN 0 AND 1),
  width               text NOT NULL DEFAULT 'narrow' CHECK (width IN ('narrow', 'wide', 'full')),
  acl_id              uuid NOT NULL REFERENCES omz.docs_acls(id),
  own_acl             boolean NOT NULL DEFAULT false,
  status              text NOT NULL DEFAULT 'current' CHECK (status IN ('current', 'archived')),
  verified_at         timestamptz,
  verified_by         uuid REFERENCES omz.people(id),
  owner_id            uuid REFERENCES omz.people(id),
  created_by          uuid REFERENCES omz.people(id),
  created_api_key_id  uuid REFERENCES omz.access_api_keys(id) ON DELETE SET NULL,
  created_via_agent   boolean NOT NULL DEFAULT false,
  updated_by          uuid REFERENCES omz.people(id),
  updated_api_key_id  uuid REFERENCES omz.access_api_keys(id) ON DELETE SET NULL,
  updated_via_agent   boolean NOT NULL DEFAULT false,
  content_rev         bigint NOT NULL DEFAULT 0,
  -- The Yjs update seq the derived content was read at: a refresh read at an older seq never overwrites a newer one.
  derived_seq         bigint NOT NULL DEFAULT 0,
  content_json        jsonb NOT NULL DEFAULT '{"type":"doc","content":[{"type":"paragraph"}]}',
  content_text        text NOT NULL DEFAULT '',
  outline             jsonb NOT NULL DEFAULT '[]',
  damage              jsonb NOT NULL DEFAULT '{"blocks": [], "elements": 0}',
  search              tsvector GENERATED ALWAYS AS (
                        setweight(to_tsvector('simple', title), 'A') || setweight(to_tsvector('english', title), 'A')
                        || setweight(to_tsvector('english', left(content_text, 400000)), 'B')) STORED,
  edited_at           timestamptz NOT NULL DEFAULT now(),
  deleted_at          timestamptz,
  deleted_by          uuid REFERENCES omz.people(id),
  trash_root          uuid,
  imported_from       jsonb,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (parent_id IS DISTINCT FROM id),
  CHECK ((deleted_at IS NULL) = (trash_root IS NULL))
);
-- A sibling renumber changes order keys only (docs.keys_only = on around that one statement): no updated_at.
CREATE TRIGGER docs_pages_touch BEFORE UPDATE ON omz.docs_pages
  FOR EACH ROW WHEN (current_setting('docs.keys_only', true) IS DISTINCT FROM 'on')
  EXECUTE FUNCTION omz.docs_touch_updated_at();
CREATE INDEX docs_pages_tree_idx ON omz.docs_pages (space_id, parent_id, position) WHERE deleted_at IS NULL;
CREATE INDEX docs_pages_children_idx ON omz.docs_pages (parent_id, position, id) WHERE deleted_at IS NULL;
-- Subtree walks that include trashed pages (move, delete forever) and the parent_id cascade look pages up by parent.
CREATE INDEX docs_pages_parent_idx ON omz.docs_pages (parent_id, id DESC);
CREATE INDEX docs_pages_acl_idx ON omz.docs_pages (acl_id, id DESC);
CREATE INDEX docs_pages_trash_idx ON omz.docs_pages (space_id, deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL;
CREATE INDEX docs_pages_trash_root_idx ON omz.docs_pages (trash_root) WHERE trash_root IS NOT NULL;
CREATE INDEX docs_pages_edited_idx ON omz.docs_pages (space_id, edited_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX docs_pages_owner_idx ON omz.docs_pages (owner_id, id DESC);
CREATE INDEX docs_pages_creator_idx ON omz.docs_pages (created_by, id DESC);
CREATE INDEX docs_pages_search_idx ON omz.docs_pages USING gin (search);

ALTER TABLE omz.docs_spaces ADD CONSTRAINT docs_spaces_home_page_fk
  FOREIGN KEY (home_page_id) REFERENCES omz.docs_pages(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;

-- Access lexemes 'acl <uuid>' and 'spc <uuid>': the space keeps them apart from words (no parser emits one), so
-- only a search's own access probe, built from stored ids, can name them.
CREATE FUNCTION omz.docs_access_lexemes(acl uuid, space uuid) RETURNS tsvector
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  RETURN array_to_tsvector(ARRAY['acl ' || acl::text, 'spc ' || space::text]);

-- One indexed value per page holds words and access, so a probe for "words AND access key" cannot be planned as
-- "all matches, then filter by access": hidden pages add no rows. fastupdate off: every probe would otherwise read
-- the whole pending list, and a search makes one probe per access key.
CREATE INDEX docs_pages_search_access_idx
  ON omz.docs_pages USING gin ((search || omz.docs_access_lexemes(acl_id, space_id)))
  WITH (fastupdate = off) WHERE deleted_at IS NULL;

-- With pg_trgm: title trigrams for fuzzy title search, and the same trigrams plus the access lexemes for typo
-- candidates.
DO $$
DECLARE
  s text := omz.docs_trgm_schema();
BEGIN
  IF s IS NOT NULL THEN
    EXECUTE format('CREATE INDEX docs_pages_title_trgm_idx ON omz.docs_pages USING gin (title %I.gin_trgm_ops)', s);
    EXECUTE format($f$CREATE FUNCTION omz.docs_title_trigrams(title text, acl uuid, space uuid) RETURNS tsvector
                      LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
                      RETURN array_to_tsvector(%I.show_trgm(title)) || omz.docs_access_lexemes(acl, space)$f$, s);
    CREATE INDEX docs_pages_title_access_idx
      ON omz.docs_pages USING gin (omz.docs_title_trigrams(title, acl_id, space_id))
      WITH (fastupdate = off) WHERE deleted_at IS NULL;
  END IF;
END $$;

-- The Yjs document of a page: one compacted state (covering seq <= page_state.seq) plus later updates (lib0 v1).
CREATE TABLE omz.docs_page_state (
  page_id     uuid PRIMARY KEY REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  seq         bigint NOT NULL,
  state       bytea NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE omz.docs_page_updates (
  seq         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  page_id     uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  "update"    bytea NOT NULL,
  person_id   uuid REFERENCES omz.people(id),
  api_key_id  uuid REFERENCES omz.access_api_keys(id) ON DELETE SET NULL,
  via_agent   boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX docs_page_updates_page_seq_idx ON omz.docs_page_updates (page_id, seq);
