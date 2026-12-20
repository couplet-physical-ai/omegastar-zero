-- The NDA (one-way) and MNDA (mutual) wording an admin edits in Sign, one document per kind.
-- `html` is the canonical wording with its fill-in fields; `starter` names the starter it came from, if any.
CREATE TABLE omz.sign_nda_documents (
    kind text PRIMARY KEY CHECK (kind IN ('nda', 'mnda')),
    title text NOT NULL,
    html text NOT NULL,
    starter text,
    version integer NOT NULL DEFAULT 1,
    updated_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Kinds whose starter was loaded once, so a document an admin deleted stays deleted.
CREATE TABLE omz.sign_nda_seeded (
    kind text PRIMARY KEY CHECK (kind IN ('nda', 'mnda')),
    seeded_at timestamptz NOT NULL DEFAULT now()
);

-- The frozen copy of each NDA or MNDA sent: the wording and values exactly as sent, and the Sign document.
-- Editing the wording later never changes these rows. Deleting the Sign document deletes its row.
CREATE TABLE omz.sign_nda_sent (
    document_id bigint PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('nda', 'mnda')),
    title text NOT NULL,
    html text NOT NULL,
    field_values jsonb NOT NULL,
    starter text,
    modified boolean NOT NULL,
    version integer NOT NULL,
    pages integer NOT NULL,
    pdf_sha256 text NOT NULL,
    sent_by uuid NOT NULL,
    sent_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX sign_nda_sent_kind ON omz.sign_nda_sent (kind, sent_at);
