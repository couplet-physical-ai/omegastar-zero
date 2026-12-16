ALTER TABLE omz.access_login_states
    ADD COLUMN return_to text,
    ADD COLUMN person uuid,
    ADD COLUMN handoff uuid;

CREATE TABLE omz.access_handoffs (
    id uuid PRIMARY KEY,
    poll_hash bytea NOT NULL,
    method text NOT NULL,
    person uuid,
    expires_at timestamptz NOT NULL
);
