CREATE TABLE omz.platform_apis (
    slug text PRIMARY KEY CHECK (slug ~ '^[a-z][a-z0-9-]{0,29}$'),
    status text NOT NULL CHECK (status IN ('live', 'archived')),
    spec jsonb NOT NULL,
    revision bigint NOT NULL CHECK (revision >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid
);

CREATE TABLE omz.platform_api_revisions (
    slug text NOT NULL REFERENCES omz.platform_apis (slug) ON DELETE CASCADE,
    revision bigint NOT NULL,
    spec jsonb NOT NULL,
    changes jsonb NOT NULL DEFAULT '[]'::jsonb,
    note text NOT NULL DEFAULT '',
    actor_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (slug, revision)
);

CREATE TABLE omz.platform_sequences (
    slug text NOT NULL REFERENCES omz.platform_apis (slug) ON DELETE CASCADE,
    field text NOT NULL,
    last bigint NOT NULL,
    PRIMARY KEY (slug, field)
);

CREATE TABLE omz.platform_layout_base (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    layout jsonb NOT NULL,
    revision bigint NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid
);

CREATE TABLE omz.platform_layout_overlays (
    slug text PRIMARY KEY CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
    scope text NOT NULL CHECK (scope IN ('org', 'audience', 'person')),
    person_id uuid UNIQUE,
    name text NOT NULL DEFAULT '',
    audience jsonb NOT NULL DEFAULT '{}'::jsonb,
    priority integer NOT NULL DEFAULT 0,
    enabled boolean NOT NULL DEFAULT true,
    ops jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(ops) = 'array'),
    revision bigint NOT NULL DEFAULT 1,
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid,
    CHECK ((scope = 'person') = (person_id IS NOT NULL))
);

CREATE TABLE omz.platform_plugins (
    id text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{0,39}$'),
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    source text NOT NULL CHECK (source IN ('remote', 'bundle')),
    url text,
    entry text NOT NULL,
    remote_name text NOT NULL,
    exposes jsonb NOT NULL DEFAULT '{}'::jsonb,
    enabled boolean NOT NULL DEFAULT false,
    audience jsonb NOT NULL DEFAULT '{"everyone": true}'::jsonb,
    version bigint NOT NULL DEFAULT 0,
    digest text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid,
    CHECK ((source = 'remote') = (url IS NOT NULL))
);

CREATE TABLE omz.platform_plugin_files (
    plugin_id text NOT NULL REFERENCES omz.platform_plugins (id) ON DELETE CASCADE,
    path text NOT NULL,
    content_type text NOT NULL,
    bytes bytea NOT NULL,
    PRIMARY KEY (plugin_id, path)
);
