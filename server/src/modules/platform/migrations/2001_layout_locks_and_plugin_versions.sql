ALTER TABLE omz.platform_layout_overlays ADD COLUMN locked boolean NOT NULL DEFAULT false;

DROP TABLE omz.platform_plugin_files;
DROP TABLE omz.platform_plugins;

CREATE TABLE omz.platform_plugins (
    id text PRIMARY KEY CHECK (id ~ '^[a-z0-9]+(\.[a-z0-9][a-z0-9-]{0,40}){1,3}$'),
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    icon text,
    enabled boolean NOT NULL DEFAULT false,
    audience jsonb NOT NULL DEFAULT '{"everyone": true}'::jsonb,
    current_version text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid
);

CREATE TABLE omz.platform_plugin_versions (
    plugin_id text NOT NULL REFERENCES omz.platform_plugins (id) ON DELETE CASCADE,
    version text NOT NULL,
    source text NOT NULL CHECK (source IN ('upload', 'url')),
    url text,
    digest text NOT NULL,
    manifest jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by uuid,
    PRIMARY KEY (plugin_id, version),
    CHECK ((source = 'url') = (url IS NOT NULL))
);

CREATE TABLE omz.platform_plugin_files (
    plugin_id text NOT NULL,
    version text NOT NULL,
    path text NOT NULL,
    content_type text NOT NULL,
    bytes bytea NOT NULL,
    PRIMARY KEY (plugin_id, version, path),
    FOREIGN KEY (plugin_id, version) REFERENCES omz.platform_plugin_versions (plugin_id, version) ON DELETE CASCADE
);
