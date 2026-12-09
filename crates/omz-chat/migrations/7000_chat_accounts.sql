CREATE TABLE omz.chat_accounts (
    person_id uuid PRIMARY KEY,
    zulip_user_id bigint NOT NULL UNIQUE,
    delivery_email text NOT NULL,
    api_key_encrypted bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
