CREATE TABLE omz.access_sessions (
    id uuid PRIMARY KEY,
    token_hash bytea NOT NULL UNIQUE,
    user_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL
);

CREATE INDEX access_sessions_user_idx ON omz.access_sessions (user_id);

CREATE TABLE omz.access_api_keys (
    id uuid PRIMARY KEY,
    token_hash bytea NOT NULL UNIQUE,
    owner uuid NOT NULL,
    name text NOT NULL,
    scopes text[] NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz
);

CREATE INDEX access_api_keys_owner_idx ON omz.access_api_keys (owner, id);

CREATE TABLE omz.access_login_states (
    state text PRIMARY KEY,
    verifier text NOT NULL,
    redirect_uri text NOT NULL,
    expires_at timestamptz NOT NULL
);
