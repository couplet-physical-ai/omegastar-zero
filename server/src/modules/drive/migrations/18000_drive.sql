-- Drive: what OMZ keeps beside the file engine. The engine holds the files, shares, links, trash and versions; these
-- tables hold the people OMZ made engine accounts for, short-lived download links, open upload sessions, comments,
-- hand-overs of deleted people's files and the notices already sent. Person ids are plain uuids without foreign keys,
-- so deleting a person never fails on them; what they wrote keeps a name snapshot.

-- One row per person the engine knows: their engine user id and personal drive id, from the first call as them.
CREATE TABLE omz.drive_people (
  person_id         uuid PRIMARY KEY,
  engine_user_id    text NOT NULL,
  personal_drive_id text,
  synced_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX drive_people_engine_user_key ON omz.drive_people (engine_user_id);

-- Download links (`drive.files_link`): the SHA-256 of the token, never the token itself.
CREATE TABLE omz.drive_links (
  id          uuid PRIMARY KEY,
  token_hash  bytea NOT NULL UNIQUE,
  person_id   uuid NOT NULL,
  item_id     text NOT NULL,
  version_id  text,
  name        text NOT NULL,
  is_folder   boolean NOT NULL DEFAULT false,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX drive_links_expires_idx ON omz.drive_links (expires_at);

-- Upload sessions (`drive.uploads_*`): the engine's tus upload URL stays here and never reaches the client.
CREATE TABLE omz.drive_uploads (
  id          uuid PRIMARY KEY,
  person_id   uuid NOT NULL,
  drive_id    text NOT NULL,
  parent_id   text NOT NULL,
  name        text NOT NULL,
  size        bigint NOT NULL CHECK (size >= 0),
  "offset"    bigint NOT NULL DEFAULT 0 CHECK ("offset" >= 0 AND "offset" <= size),
  replace     boolean NOT NULL DEFAULT false,
  engine_url  text NOT NULL,
  item_id     text,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX drive_uploads_person_idx ON omz.drive_uploads (person_id, id DESC);
CREATE INDEX drive_uploads_expires_idx ON omz.drive_uploads (expires_at);

-- Comments on files and folders, keyed by the engine's item id (stable across renames and moves inside a drive).
-- `mentioned` is who the body names, so an edit tells only the people it adds.
CREATE TABLE omz.drive_comments (
  id           uuid PRIMARY KEY,
  item_id      text NOT NULL,
  author_id    uuid,
  author_name  text NOT NULL,
  body         text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000),
  mentioned    uuid[] NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now(),
  edited_at    timestamptz
);
CREATE INDEX drive_comments_item_idx ON omz.drive_comments (item_id, id);

-- Hand-overs: a deleted person's files, moved into one folder of their own personal drive and shared with a receiver.
CREATE TABLE omz.drive_handovers (
  id            uuid PRIMARY KEY,
  leaver_id     uuid NOT NULL,
  leaver_name   text NOT NULL,
  leaver_email  text,
  receiver_id   uuid NOT NULL,
  receiver_name text NOT NULL,
  drive_id      text NOT NULL,
  folder_id     text NOT NULL,
  folder_name   text NOT NULL,
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  removed_at    timestamptz,
  removed_by    uuid
);
CREATE INDEX drive_handovers_receiver_idx ON omz.drive_handovers (receiver_id, id DESC) WHERE removed_at IS NULL;
CREATE UNIQUE INDEX drive_handovers_folder_key ON omz.drive_handovers (folder_id) WHERE removed_at IS NULL;

-- Notices already sent (quota crossings and the like), so none goes out twice.
CREATE TABLE omz.drive_seen (
  person_id  uuid NOT NULL,
  key        text NOT NULL,
  seen_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (person_id, key)
);
