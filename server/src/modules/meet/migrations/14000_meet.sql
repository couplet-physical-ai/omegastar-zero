CREATE TABLE omz.meet_rooms (
    id uuid PRIMARY KEY,
    slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
    created_by uuid NOT NULL,
    guests_allowed boolean NOT NULL DEFAULT true,
    starts_at timestamptz,
    ends_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at)
);

CREATE UNIQUE INDEX meet_rooms_live_slug ON omz.meet_rooms (slug) WHERE deleted_at IS NULL;
CREATE INDEX meet_rooms_listing ON omz.meet_rooms (created_at DESC, id DESC) WHERE deleted_at IS NULL;
