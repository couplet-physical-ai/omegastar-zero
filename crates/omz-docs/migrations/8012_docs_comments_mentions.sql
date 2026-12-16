-- Comments, reactions and mentions.

-- Page comments and inline comments (anchored by Yjs relative positions); thread_id is the root's id. Every comment
-- has a person author, except one an import brought in for someone People does not know.
CREATE TABLE omz.docs_comments (
  id             uuid PRIMARY KEY DEFAULT omz.docs_uuid_v7(),
  page_id        uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  thread_id      uuid NOT NULL,
  parent_id      uuid REFERENCES omz.docs_comments(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('page', 'inline')),
  body_json      jsonb NOT NULL,
  body_text      text NOT NULL DEFAULT '',
  anchor         jsonb,
  -- The text a converted v0.1 comment was made on (v0.1 kept no block anchor).
  quote          text CHECK (char_length(quote) <= 4000),
  resolved_at    timestamptz,
  resolved_by    uuid REFERENCES omz.people(id),
  author_id      uuid REFERENCES omz.people(id),
  api_key_id     uuid REFERENCES omz.access_api_keys(id) ON DELETE SET NULL,
  via_agent      boolean NOT NULL DEFAULT false,
  edited_at      timestamptz,
  deleted_at     timestamptz,
  imported_from  jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (author_id IS NOT NULL OR imported_from IS NOT NULL),
  CHECK (parent_id IS NOT NULL OR thread_id = id),
  CHECK (parent_id IS NOT NULL OR (kind = 'inline') = (anchor IS NOT NULL))
);
CREATE TRIGGER docs_comments_touch BEFORE UPDATE ON omz.docs_comments
  FOR EACH ROW EXECUTE FUNCTION omz.docs_touch_updated_at();
CREATE INDEX docs_comments_page_roots_idx ON omz.docs_comments (page_id, id DESC) WHERE parent_id IS NULL;
CREATE INDEX docs_comments_thread_idx ON omz.docs_comments (thread_id, id);
CREATE INDEX docs_comments_author_idx ON omz.docs_comments (author_id, id DESC);

CREATE TABLE omz.docs_reactions (
  target_kind  text NOT NULL CHECK (target_kind IN ('page', 'comment')),
  target_id    uuid NOT NULL,
  page_id      uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  person_id    uuid NOT NULL REFERENCES omz.people(id),
  emoji        text NOT NULL CHECK (char_length(emoji) BETWEEN 1 AND 64),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (target_kind, target_id, person_id, emoji)
);
CREATE INDEX docs_reactions_page_idx ON omz.docs_reactions (page_id);

-- People mentioned in a page body (comment_id null) or a comment.
-- A new row is a notification, sent through omz-notify.
-- A re-save that keeps the mention adds no row, so nothing is sent twice.
CREATE TABLE omz.docs_mentions (
  id            uuid PRIMARY KEY DEFAULT omz.docs_uuid_v7(),
  page_id       uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  comment_id    uuid REFERENCES omz.docs_comments(id) ON DELETE CASCADE,
  person_id     uuid NOT NULL REFERENCES omz.people(id),
  block_id      text NOT NULL DEFAULT '',
  mentioned_by  uuid REFERENCES omz.people(id),
  api_key_id    uuid REFERENCES omz.access_api_keys(id) ON DELETE SET NULL,
  via_agent     boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX docs_mentions_body_key ON omz.docs_mentions (page_id, person_id, block_id) WHERE comment_id IS NULL;
CREATE UNIQUE INDEX docs_mentions_comment_key ON omz.docs_mentions (comment_id, person_id) WHERE comment_id IS NOT NULL;
CREATE INDEX docs_mentions_person_idx ON omz.docs_mentions (person_id, id DESC);
