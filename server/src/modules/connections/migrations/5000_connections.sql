CREATE TABLE omz.connections (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    slug text NOT NULL UNIQUE,
    description text NOT NULL DEFAULT '',
    base_url text NOT NULL,
    auth_kind text NOT NULL CHECK (auth_kind IN ('bearer', 'header', 'basic', 'query', 'none')),
    auth_parameter text,
    secret_ciphertext bytea,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((auth_kind IN ('header', 'query')) = (auth_parameter IS NOT NULL))
);

CREATE TABLE omz.connections_approvers (
    connection_id uuid NOT NULL REFERENCES omz.connections(id) ON DELETE CASCADE,
    target_kind text NOT NULL CHECK (target_kind IN ('person', 'group')),
    target_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (connection_id, target_kind, target_id)
);

CREATE TABLE omz.connections_grants (
    id uuid PRIMARY KEY,
    connection_id uuid NOT NULL REFERENCES omz.connections(id) ON DELETE CASCADE,
    target_kind text NOT NULL CHECK (target_kind IN ('person', 'group')),
    target_id uuid NOT NULL,
    level text NOT NULL CHECK (level IN ('read', 'write')),
    expires_at timestamptz,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);

CREATE INDEX connections_grants_target_idx
    ON omz.connections_grants (target_kind, target_id, connection_id)
    WHERE revoked_at IS NULL;

CREATE TABLE omz.connections_requests (
    id uuid PRIMARY KEY,
    requester uuid NOT NULL,
    connection_id uuid NOT NULL REFERENCES omz.connections(id) ON DELETE CASCADE,
    level text NOT NULL CHECK (level IN ('read', 'write')),
    reason text NOT NULL,
    status text NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
    decided_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    decided_at timestamptz
);

CREATE INDEX connections_requests_status_idx
    ON omz.connections_requests (status, created_at DESC);

CREATE TABLE omz.connections_calls (
    id uuid PRIMARY KEY,
    actor_id uuid NOT NULL,
    connection_id uuid NOT NULL,
    connection_slug text NOT NULL,
    method text NOT NULL,
    path text NOT NULL,
    status integer NOT NULL,
    duration_ms bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX connections_calls_created_idx
    ON omz.connections_calls (created_at DESC);
