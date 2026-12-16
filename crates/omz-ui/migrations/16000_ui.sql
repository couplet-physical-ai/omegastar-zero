-- Sidebar layouts: the server default, kept under the nil UUID, and each person's own under their id.
CREATE TABLE omz.ui_sidebars (
    owner uuid PRIMARY KEY,
    pinned text[] NOT NULL,
    more text[] NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
