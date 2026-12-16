CREATE TABLE omz.proxmox_hosts (
    id uuid PRIMARY KEY,
    name text NOT NULL CHECK (name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
    url text NOT NULL,
    cluster text,
    token_id text NOT NULL,
    token_secret bytea NOT NULL,
    fingerprint text CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
    endpoints jsonb NOT NULL DEFAULT '[]',
    nodes text[] NOT NULL DEFAULT '{}',
    added_by uuid,
    added_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    last_seen timestamptz,
    last_error text
);

CREATE UNIQUE INDEX proxmox_hosts_name ON omz.proxmox_hosts (name);
CREATE UNIQUE INDEX proxmox_hosts_cluster ON omz.proxmox_hosts (cluster) WHERE cluster IS NOT NULL;

CREATE TABLE omz.proxmox_enroll_codes (
    code_hash bytea PRIMARY KEY,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    used_at timestamptz,
    host_id uuid
);

CREATE TABLE omz.proxmox_alerts (
    id text PRIMARY KEY,
    host_id uuid NOT NULL,
    kind text NOT NULL,
    severity text NOT NULL CHECK (severity IN ('warning', 'critical')),
    target text NOT NULL,
    message text NOT NULL,
    since timestamptz NOT NULL
);
