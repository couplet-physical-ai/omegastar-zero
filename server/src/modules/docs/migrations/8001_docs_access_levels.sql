-- Members and groups of a members-only space either read it or also change it.
ALTER TABLE omz.docs_space_members
    ADD COLUMN level text NOT NULL DEFAULT 'write' CHECK (level IN ('read', 'write'));
ALTER TABLE omz.docs_space_groups
    ADD COLUMN level text NOT NULL DEFAULT 'write' CHECK (level IN ('read', 'write'));
