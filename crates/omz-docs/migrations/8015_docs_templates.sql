-- Templates. space_id null = a global template; slug names the seeded ones so boot can upsert them.
CREATE TABLE omz.docs_templates (
  id            uuid PRIMARY KEY DEFAULT omz.docs_uuid_v7(),
  space_id      uuid REFERENCES omz.docs_spaces(id) ON DELETE CASCADE,
  slug          text UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  name          text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  description   text NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
  icon          text CHECK (char_length(icon) BETWEEN 1 AND 64),
  category      text NOT NULL DEFAULT 'general' CHECK (char_length(category) BETWEEN 1 AND 64),
  content_json  jsonb NOT NULL,
  created_by    uuid REFERENCES omz.people(id),
  deleted_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER docs_templates_touch BEFORE UPDATE ON omz.docs_templates
  FOR EACH ROW EXECUTE FUNCTION omz.docs_touch_updated_at();
CREATE INDEX docs_templates_space_idx ON omz.docs_templates (space_id, id DESC) WHERE deleted_at IS NULL;
