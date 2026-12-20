-- Live editing of Drive files: a file open in an editor is a Yjs room, stored here as a Docs page's is (one
-- compacted state plus the updates after it). The room is built on one version of the file, its seed; its changes
-- go back into the file as new versions (snapshots). Rows go when the file is deleted or the room re-seeds.

-- One row per file that has a room. `epoch` names the document the room holds: a re-seed (the file changed outside
-- the room) makes a new one, so a client holding the old one merges nothing. `seed` is the file's content the room
-- was built from (the editors open it), `base_etag` the file's etag after the room's last snapshot, which the next
-- snapshot names in If-Match. `dirty`: the room holds changes that are not in the file yet.
CREATE TABLE omz.drive_live_files (
  item_id      text PRIMARY KEY,
  epoch        uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('docx', 'xlsx', 'csv', 'pptx', 'pdf')),
  name         text NOT NULL,
  seed         bytea NOT NULL,
  seed_etag    text NOT NULL,
  base_etag    text NOT NULL,
  dirty        boolean NOT NULL DEFAULT false,
  snapshot     bytea,
  snapshot_seq bigint NOT NULL DEFAULT 0,
  saved_at     timestamptz,
  saved_by     uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- The updates after the compacted state, attributed (person ids without foreign keys, as the rest of Drive).
CREATE TABLE omz.drive_live_updates (
  seq        bigserial PRIMARY KEY,
  item_id    text NOT NULL REFERENCES omz.drive_live_files (item_id) ON DELETE CASCADE,
  "update"   bytea NOT NULL,
  person_id  uuid,
  api_key_id uuid,
  via_agent  boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX drive_live_updates_item_idx ON omz.drive_live_updates (item_id, seq);
