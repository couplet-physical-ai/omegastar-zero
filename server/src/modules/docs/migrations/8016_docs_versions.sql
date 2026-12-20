-- Immutable snapshots. kind says why it was taken; number counts up per page from 1.
CREATE TABLE omz.docs_page_versions (
  id              uuid PRIMARY KEY DEFAULT omz.docs_uuid_v7(),
  page_id         uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  number          integer NOT NULL CHECK (number >= 1),
  kind            text NOT NULL CHECK (kind IN ('auto', 'named', 'restore', 'import', 'agent')),
  label           text CHECK (char_length(label) BETWEEN 1 AND 200),
  title           text NOT NULL,
  content_json    jsonb NOT NULL,
  state           bytea NOT NULL,
  content_rev     bigint NOT NULL,
  author_id       uuid REFERENCES omz.people(id),
  api_key_id      uuid REFERENCES omz.access_api_keys(id) ON DELETE SET NULL,
  via_agent       boolean NOT NULL DEFAULT false,
  contributors    uuid[] NOT NULL DEFAULT '{}',
  restored_from   integer,
  source_version  integer,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (page_id, number)
);
CREATE INDEX docs_page_versions_page_idx ON omz.docs_page_versions (page_id, number DESC);

-- High-water mark of each page's version numbers: a withdrawn restore snapshot's number is never handed out again.
-- Its own table, so numbering never updates docs_pages (no updated_at bump); takers hold the page's row lock.
CREATE TABLE omz.docs_page_version_counters (
  page_id  uuid PRIMARY KEY REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  counter  integer NOT NULL CHECK (counter > 0)
);
