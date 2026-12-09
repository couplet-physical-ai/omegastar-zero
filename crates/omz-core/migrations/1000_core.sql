CREATE TABLE omz.audit_log (
    id uuid PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT now(),
    actor_kind text NOT NULL,
    actor_id uuid,
    action text NOT NULL,
    target text NOT NULL,
    data jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX audit_log_target_idx ON omz.audit_log (target, id DESC);

CREATE TABLE omz.settings (
    key text PRIMARY KEY,
    value jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE omz.modules (
    id text PRIMARY KEY,
    enabled boolean NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
