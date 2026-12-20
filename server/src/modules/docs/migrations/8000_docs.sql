CREATE TABLE omz.docs_spaces (
    id uuid PRIMARY KEY,
    key text NOT NULL UNIQUE,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    icon text,
    visibility text NOT NULL CHECK (visibility IN ('everyone', 'members')),
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE omz.docs_space_members (
    space_id uuid NOT NULL REFERENCES omz.docs_spaces(id) ON DELETE CASCADE,
    person_id uuid NOT NULL,
    PRIMARY KEY (space_id, person_id)
);

CREATE TABLE omz.docs_space_groups (
    space_id uuid NOT NULL REFERENCES omz.docs_spaces(id) ON DELETE CASCADE,
    group_key text NOT NULL,
    PRIMARY KEY (space_id, group_key)
);

CREATE TABLE omz.docs_pages (
    id uuid PRIMARY KEY,
    space_id uuid NOT NULL REFERENCES omz.docs_spaces(id) ON DELETE CASCADE,
    parent_id uuid REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
    position bigint NOT NULL,
    title text NOT NULL,
    content jsonb NOT NULL,
    plain_text text NOT NULL DEFAULT '',
    search_vector tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
        setweight(to_tsvector('simple', coalesce(plain_text, '')), 'B')
    ) STORED,
    created_by uuid NOT NULL,
    updated_by uuid NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    deleted_at timestamptz,
    CHECK (id <> parent_id)
);

CREATE INDEX docs_pages_space_tree_idx ON omz.docs_pages (space_id, parent_id, position, id)
    WHERE deleted_at IS NULL;
CREATE INDEX docs_pages_search_idx ON omz.docs_pages USING gin (search_vector)
    WHERE deleted_at IS NULL;

CREATE TABLE omz.docs_revisions (
    page_id uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
    version integer NOT NULL,
    title text NOT NULL,
    content jsonb NOT NULL,
    author_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (page_id, version)
);

CREATE TABLE omz.docs_comments (
    id uuid PRIMARY KEY,
    page_id uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
    anchor_text text,
    body text NOT NULL,
    author_id uuid NOT NULL,
    resolved boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX docs_comments_page_idx ON omz.docs_comments (page_id, created_at, id);

CREATE TABLE omz.docs_favorites (
    page_id uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
    person_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (page_id, person_id)
);

CREATE TABLE omz.docs_recent_views (
    page_id uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
    person_id uuid NOT NULL,
    viewed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (page_id, person_id)
);
CREATE INDEX docs_recent_views_person_idx ON omz.docs_recent_views (person_id, viewed_at DESC);

CREATE TABLE omz.docs_templates (
    id uuid PRIMARY KEY,
    space_id uuid NOT NULL REFERENCES omz.docs_spaces(id) ON DELETE CASCADE,
    title text NOT NULL,
    description text NOT NULL DEFAULT '',
    content jsonb NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX docs_templates_space_idx ON omz.docs_templates (space_id, created_at, id);

CREATE TABLE omz.docs_attachments (
    id uuid PRIMARY KEY,
    page_id uuid NOT NULL REFERENCES omz.docs_pages(id) ON DELETE CASCADE,
    file_name text NOT NULL,
    content_type text NOT NULL,
    bytes bytea NOT NULL CHECK (octet_length(bytes) <= 20971520),
    uploaded_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX docs_attachments_page_idx ON omz.docs_attachments (page_id, created_at, id);
