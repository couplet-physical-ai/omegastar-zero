-- People who were in the directory before invites count as joined.
ALTER TABLE omz.people ADD COLUMN joined_at timestamptz;
UPDATE omz.people SET joined_at = created_at;

-- A person's other emails. `omz.people.email` stays the primary one, so every existing person's
-- current email is their primary. Emails are stored lowercased; one email belongs to one person.
CREATE TABLE omz.people_emails (
    email text PRIMARY KEY,
    person_id uuid NOT NULL REFERENCES omz.people(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX people_emails_person_idx ON omz.people_emails (person_id, email);

-- Invite links. Only the SHA-256 of the token is kept; the link itself is shown once.
CREATE TABLE omz.people_invites (
    id uuid PRIMARY KEY,
    person_id uuid NOT NULL REFERENCES omz.people(id) ON DELETE CASCADE,
    token_hash bytea NOT NULL UNIQUE,
    email_editable boolean NOT NULL DEFAULT false,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    used_at timestamptz,
    revoked_at timestamptz
);

CREATE INDEX people_invites_person_idx ON omz.people_invites (person_id, created_at DESC);
