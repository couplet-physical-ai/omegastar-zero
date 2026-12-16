-- Files: the bytes behind attachments and covers.

-- The bytes of the `pg` blob store, one row per distinct content (sha256). The `fs` store keeps them as files.
CREATE TABLE omz.docs_blobs (
  sha256      bytea PRIMARY KEY CHECK (length(sha256) = 32),
  bytes       bytea NOT NULL,
  size_bytes  bigint NOT NULL CHECK (size_bytes = octet_length(bytes)),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- One row per upload. store names the blob store holding the bytes, so changing `docs.blob_store` later keeps
-- older files readable. sha256 is indexed, never unique: an upload never tells whether the same bytes exist.
CREATE TABLE omz.docs_files (
  id            uuid PRIMARY KEY DEFAULT omz.docs_uuid_v7(),
  sha256        bytea NOT NULL CHECK (length(sha256) = 32),
  size_bytes    bigint NOT NULL CHECK (size_bytes >= 0),
  content_type  text NOT NULL,
  store         text NOT NULL CHECK (store IN ('pg', 'fs')),
  person_id     uuid REFERENCES omz.people(id),
  api_key_id    uuid REFERENCES omz.access_api_keys(id) ON DELETE SET NULL,
  via_agent     boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX docs_files_sha256_idx ON omz.docs_files (sha256);

ALTER TABLE omz.docs_pages ADD CONSTRAINT docs_pages_cover_blob_id_fkey
  FOREIGN KEY (cover_blob_id) REFERENCES omz.docs_files(id);

-- Files on a page. Downloads go through the docs routes (page access); the file id is never served openly.
CREATE TABLE omz.docs_page_attachments (
  id             uuid PRIMARY KEY DEFAULT omz.docs_uuid_v7(),
  page_id        uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  blob_id        uuid NOT NULL REFERENCES omz.docs_files(id),
  filename       text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 255),
  mime           text NOT NULL DEFAULT 'application/octet-stream',
  size_bytes     bigint NOT NULL CHECK (size_bytes >= 0),
  width          integer,
  height         integer,
  created_by     uuid REFERENCES omz.people(id),
  api_key_id     uuid REFERENCES omz.access_api_keys(id) ON DELETE SET NULL,
  via_agent      boolean NOT NULL DEFAULT false,
  deleted_at     timestamptz,
  imported_from  jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (page_id, blob_id)
);
CREATE TRIGGER docs_page_attachments_touch BEFORE UPDATE ON omz.docs_page_attachments
  FOR EACH ROW EXECUTE FUNCTION omz.docs_touch_updated_at();
CREATE INDEX docs_page_attachments_page_idx ON omz.docs_page_attachments (page_id, id DESC);
CREATE INDEX docs_page_attachments_blob_idx ON omz.docs_page_attachments (blob_id);
