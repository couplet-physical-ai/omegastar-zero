CREATE TABLE omz.services_modules (
    id text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9_]{1,30}$'),
    name text NOT NULL,
    version text NOT NULL,
    manifest jsonb NOT NULL,
    source jsonb NOT NULL,
    port integer NOT NULL UNIQUE,
    enabled boolean NOT NULL DEFAULT true,
    status text NOT NULL DEFAULT 'installing',
    detail text NOT NULL DEFAULT '',
    openapi jsonb,
    db_role text,
    service_user uuid,
    token_key uuid,
    events_cursor uuid,
    installed_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE omz.services_secrets (
    module text NOT NULL,
    name text NOT NULL,
    value bytea NOT NULL,
    PRIMARY KEY (module, name)
);
