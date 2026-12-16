-- Requests for more access to a page (page_id set) or a space; levels view, comment or edit.
CREATE TABLE omz.docs_access_requests (
  id          uuid PRIMARY KEY DEFAULT omz.docs_uuid_v7(),
  page_id     uuid REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
  space_id    uuid NOT NULL REFERENCES omz.docs_spaces(id) ON DELETE CASCADE,
  person_id   uuid NOT NULL REFERENCES omz.people(id),
  level       smallint NOT NULL CHECK (level BETWEEN 1 AND 3),
  message     text NOT NULL DEFAULT '' CHECK (char_length(message) <= 1000),
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'granted', 'denied')),
  decided_by  uuid REFERENCES omz.people(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER docs_access_requests_touch BEFORE UPDATE ON omz.docs_access_requests
  FOR EACH ROW EXECUTE FUNCTION omz.docs_touch_updated_at();
CREATE UNIQUE INDEX docs_access_requests_one_pending_key ON omz.docs_access_requests (page_id, person_id)
  WHERE status = 'pending';
CREATE INDEX docs_access_requests_space_idx ON omz.docs_access_requests (space_id, id DESC) WHERE status = 'pending';
