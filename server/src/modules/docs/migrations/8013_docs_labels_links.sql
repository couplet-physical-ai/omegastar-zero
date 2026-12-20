-- Labels and page links.

CREATE TABLE omz.docs_labels (
  id          uuid PRIMARY KEY DEFAULT omz.docs_uuid_v7(),
  name        text NOT NULL UNIQUE CHECK (name = lower(name) AND name ~ '^[^\s,]{1,64}$'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE
  s text := omz.docs_trgm_schema();
BEGIN
  IF s IS NOT NULL THEN
    EXECUTE format('CREATE INDEX docs_labels_name_trgm_idx ON omz.docs_labels USING gin (name %I.gin_trgm_ops)', s);
  END IF;
END $$;

CREATE TABLE omz.docs_page_labels (
  page_id     uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  label_id    uuid NOT NULL REFERENCES omz.docs_labels(id) ON DELETE CASCADE,
  added_by    uuid REFERENCES omz.people(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (page_id, label_id)
);
CREATE INDEX docs_page_labels_label_idx ON omz.docs_page_labels (label_id, page_id);

-- Outgoing references of a page's current content (derived): target = page:<uuid> | url:<url> | entity:<kind>:<id>.
CREATE TABLE omz.docs_page_links (
  from_page   uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  target      text NOT NULL CHECK (char_length(target) <= 2100),
  kind        text NOT NULL CHECK (kind IN ('page', 'include', 'url', 'entity')),
  to_page     uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (from_page, target)
);
CREATE INDEX docs_page_links_to_idx ON omz.docs_page_links (to_page, from_page) WHERE to_page IS NOT NULL;
