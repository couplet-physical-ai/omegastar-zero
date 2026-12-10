CREATE TABLE omz.notify_devices (
    id uuid PRIMARY KEY,
    person_id uuid NOT NULL,
    platform text NOT NULL,
    token text NOT NULL UNIQUE,
    bundle_id text NOT NULL,
    environment text NOT NULL,
    name text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX notify_devices_person_idx ON omz.notify_devices (person_id);

CREATE TABLE omz.notify_inbox (
    id uuid PRIMARY KEY,
    person_id uuid NOT NULL,
    kind text NOT NULL,
    title text NOT NULL,
    subtitle text,
    body text NOT NULL,
    url text NOT NULL,
    actor_id uuid,
    actor_email text,
    actor_name text,
    data jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    read_at timestamptz
);

CREATE INDEX notify_inbox_person_idx ON omz.notify_inbox (person_id, id DESC);
CREATE INDEX notify_inbox_unread_idx ON omz.notify_inbox (person_id) WHERE read_at IS NULL;

CREATE TABLE omz.notify_preferences (
    person_id uuid PRIMARY KEY,
    value jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
