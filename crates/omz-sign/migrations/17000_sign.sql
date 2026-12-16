-- Each person's account in the signing engine. The API token itself is a module secret (`token.<person id>`).
CREATE TABLE omz.sign_people (
    person_id uuid PRIMARY KEY,
    engine_user integer NOT NULL,
    engine_team integer NOT NULL,
    email text NOT NULL,
    webhook_id text,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX sign_people_team ON omz.sign_people (engine_team);

-- Copies of completed documents: the signed PDF and the signing certificate.
CREATE TABLE omz.sign_files (
    document_id bigint NOT NULL,
    kind text NOT NULL CHECK (kind IN ('signed', 'certificate')),
    owner_id uuid NOT NULL,
    title text NOT NULL,
    bytes bytea NOT NULL,
    sha256 text NOT NULL,
    stored_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (document_id, kind)
);

-- Public links to a completed document's signed PDF.
CREATE TABLE omz.sign_shares (
    id uuid PRIMARY KEY,
    document_id bigint NOT NULL,
    token text NOT NULL UNIQUE,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    views integer NOT NULL DEFAULT 0
);

CREATE INDEX sign_shares_document ON omz.sign_shares (document_id);

-- What the server last heard each recipient did, so a webhook (sent again or late) notifies once per step.
CREATE TABLE omz.sign_seen (
    document_id bigint NOT NULL,
    recipient_id bigint NOT NULL,
    opened boolean NOT NULL DEFAULT false,
    signed boolean NOT NULL DEFAULT false,
    declined boolean NOT NULL DEFAULT false,
    PRIMARY KEY (document_id, recipient_id)
);

-- Document-wide events already handled: completed, declined.
CREATE TABLE omz.sign_events (
    id text PRIMARY KEY,
    received_at timestamptz NOT NULL DEFAULT now()
);
