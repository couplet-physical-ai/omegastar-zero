CREATE TABLE omz.erp_keys (
    person_id uuid PRIMARY KEY,
    erp_user text NOT NULL,
    key_encrypted bytea NOT NULL,
    permissions text[] NOT NULL DEFAULT '{}',
    roles text[] NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX erp_keys_user ON omz.erp_keys (lower(erp_user));

CREATE TABLE omz.erp_links (
    id uuid PRIMARY KEY,
    doctype text NOT NULL,
    docname text NOT NULL,
    target_kind text NOT NULL CHECK (target_kind IN ('task', 'chat', 'doc')),
    target_id text NOT NULL,
    title text,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (doctype, docname, target_kind, target_id)
);

CREATE INDEX erp_links_target ON omz.erp_links (target_kind, target_id);

CREATE TABLE omz.erp_events (
    id uuid PRIMARY KEY,
    event text NOT NULL,
    doctype text NOT NULL,
    docname text NOT NULL,
    actor_email text,
    data jsonb NOT NULL DEFAULT '{}',
    received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX erp_events_doc ON omz.erp_events (doctype, docname);
CREATE UNIQUE INDEX erp_events_once ON omz.erp_events (event, doctype, docname);
