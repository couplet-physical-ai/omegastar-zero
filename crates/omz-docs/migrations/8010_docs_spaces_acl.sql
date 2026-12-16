-- Spaces and access lists.

-- An access list. A space owns one; a restricted page owns one; every other page shares its nearest owner's.
CREATE TABLE omz.docs_acls (
  id          uuid PRIMARY KEY DEFAULT omz.docs_uuid_v7(),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- principal, lower case: everyone | person:<uuid> | department:<uuid> | team:<uuid> | group:<uuid> | role:<name>.
-- Person ids are omz.people ids; department and team ids are People's (identity provider group ids, as are group
-- ids); a role is a realm role or an API key scope. level: 1 view, 2 comment, 3 edit, 4 admin.
CREATE TABLE omz.docs_acl_grants (
  acl_id      uuid NOT NULL REFERENCES omz.docs_acls(id) ON DELETE CASCADE,
  principal   text NOT NULL CONSTRAINT docs_acl_grants_principal_check CHECK (
                principal = lower(principal)
                AND principal ~ '^(everyone|(person|department|team|group):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|role:\S{1,255})$'),
  level       smallint NOT NULL CHECK (level BETWEEN 1 AND 4),
  label       text NOT NULL DEFAULT '' CHECK (char_length(label) <= 320),
  granted_by  uuid REFERENCES omz.people(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (acl_id, principal)
);
CREATE INDEX docs_acl_grants_principal_idx ON omz.docs_acl_grants (principal, acl_id) INCLUDE (level);

-- A caller's level in every ACL that names one of its principal keys (inlined by the planner).
CREATE FUNCTION omz.docs_acl_levels(keys text[]) RETURNS TABLE (acl_id uuid, level smallint)
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT g.acl_id, max(g.level) FROM omz.docs_acl_grants g WHERE g.principal = ANY(keys) GROUP BY g.acl_id $$;

-- The id a principal key names; null for everyone, a role or anything not in a key's form.
CREATE FUNCTION omz.docs_principal_id(p text) RETURNS uuid
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN CASE WHEN p ~ '^[a-z]+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN split_part(p, ':', 2)::uuid END;

-- A person grant names a People row. A reused address or a rename never moves a grant: keys hold ids.
CREATE FUNCTION omz.docs_refuse_unknown_person_grant() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM omz.people p WHERE p.id = omz.docs_principal_id(NEW.principal)) THEN
    RAISE foreign_key_violation USING
      MESSAGE = 'insert or update on table "docs_acl_grants" violates foreign key constraint "docs_acl_grants_person_fkey"',
      DETAIL = format('Key (principal)=(%s) is not present in table "people".', NEW.principal),
      SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME, COLUMN = 'principal', CONSTRAINT = 'docs_acl_grants_person_fkey';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER docs_acl_grants_person_ins BEFORE INSERT ON omz.docs_acl_grants FOR EACH ROW
  WHEN (NEW.principal LIKE 'person:%') EXECUTE FUNCTION omz.docs_refuse_unknown_person_grant();
CREATE TRIGGER docs_acl_grants_person_upd BEFORE UPDATE OF principal ON omz.docs_acl_grants FOR EACH ROW
  WHEN (NEW.principal LIKE 'person:%' AND NEW.principal IS DISTINCT FROM OLD.principal)
  EXECUTE FUNCTION omz.docs_refuse_unknown_person_grant();

-- Team spaces use upper-case keys; personal spaces use ~<email local part>.
-- A personal space is its owner's alone: no grant and no admin reaches it.
-- A hidden space, an import's personal space with no owner left, is seen by nobody;
-- only the admin orphan list finds it.
CREATE TABLE omz.docs_spaces (
  id             uuid PRIMARY KEY DEFAULT omz.docs_uuid_v7(),
  key            text NOT NULL UNIQUE CHECK (key ~ '^[A-Z][A-Z0-9]{1,15}$' OR key ~ '^~[a-z0-9][a-z0-9._-]{0,63}$'),
  name           text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  description    text NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000),
  icon           text CHECK (char_length(icon) BETWEEN 1 AND 64),
  kind           text NOT NULL DEFAULT 'team' CHECK (kind IN ('team', 'personal', 'archive')),
  home_page_id   uuid,
  acl_id         uuid NOT NULL REFERENCES omz.docs_acls(id),
  owner_id       uuid REFERENCES omz.people(id),
  created_by     uuid REFERENCES omz.people(id),
  tree_rev       bigint NOT NULL DEFAULT 1,
  archived_at    timestamptz,
  deleted_at     timestamptz,
  deleted_by     uuid REFERENCES omz.people(id),
  hidden_at      timestamptz,
  shared         boolean GENERATED ALWAYS AS (kind <> 'personal' AND hidden_at IS NULL) STORED,
  imported_from  jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'personal') = (key LIKE '~%')),
  CHECK (kind <> 'personal' OR owner_id IS NOT NULL)
);
CREATE TRIGGER docs_spaces_touch BEFORE UPDATE ON omz.docs_spaces
  FOR EACH ROW EXECUTE FUNCTION omz.docs_touch_updated_at();
CREATE UNIQUE INDEX docs_spaces_one_personal_key ON omz.docs_spaces (owner_id) WHERE kind = 'personal';
CREATE INDEX docs_spaces_acl_idx ON omz.docs_spaces (acl_id, id DESC);
CREATE INDEX docs_spaces_kind_idx ON omz.docs_spaces (kind, id DESC) WHERE deleted_at IS NULL;

-- v0.1 space keys (lower case with hyphens) that still resolve to the space converted from them.
CREATE TABLE omz.docs_space_aliases (
  old_key     text PRIMARY KEY CHECK (char_length(old_key) BETWEEN 1 AND 80),
  space_id    uuid NOT NULL REFERENCES omz.docs_spaces(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX docs_space_aliases_space_idx ON omz.docs_space_aliases (space_id);

-- How docs responses name a person (PersonRef); null for an id People does not know. Functions that read People
-- tables keep their bodies as strings, so People may change its columns without dropping them.
CREATE FUNCTION omz.docs_person_json(pid uuid) RETURNS jsonb
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT jsonb_build_object('id', p.id, 'email', p.email, 'name', omz.docs_display_name(p.name, p.email),
                                  'avatar_url', CASE WHEN p.photo IS NOT NULL
                                                     THEN '/api/v1/people/' || p.id || '/photo?v=' || p.photo_version
                                                END)
        FROM omz.people p WHERE p.id = pid $$;

-- A grant's label from current People data, so a rename shows at once. Teams and groups live in the identity
-- provider: the server names them (the team name here is People's copy).
CREATE FUNCTION omz.docs_principal_label(p text) RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT CASE
    WHEN p = 'everyone' THEN 'Everyone'
    WHEN p LIKE 'person:%' THEN coalesce((SELECT omz.docs_display_name(x.name, x.email) FROM omz.people x
                                          WHERE x.id = omz.docs_principal_id(p)), 'Unknown person')
    WHEN p LIKE 'department:%' THEN (SELECT d.name FROM omz.people_departments d WHERE d.id = omz.docs_principal_id(p))
    WHEN p LIKE 'team:%' THEN (SELECT t.name FROM omz.people_teams t WHERE t.id = omz.docs_principal_id(p))
    WHEN p LIKE 'role:%' THEN substr(p, 6)
  END $$;

-- A department People does not list: its grants stay listed and confer nothing.
-- Teams and groups live in the identity provider, so the server judges them.
CREATE FUNCTION omz.docs_principal_gone(p text) RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT p LIKE 'department:%'
               AND NOT EXISTS (SELECT 1 FROM omz.people_departments d WHERE d.id = omz.docs_principal_id(p)) $$;

-- Active people a principal covers now, where the database alone can count them: everyone and departments. Null
-- for people (one), roles, teams and groups (their members live in the identity provider).
CREATE FUNCTION omz.docs_principal_members(p text) RETURNS bigint
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT CASE
    WHEN p = 'everyone' THEN (SELECT count(*) FROM omz.people x WHERE x.active)
    WHEN p LIKE 'department:%' THEN (SELECT count(*) FROM omz.people x
                                     WHERE x.active AND x.department_id = omz.docs_principal_id(p))
  END $$;

DO $$
DECLARE
  s text := omz.docs_trgm_schema();
BEGIN
  IF s IS NOT NULL THEN
    EXECUTE format('CREATE INDEX docs_spaces_name_trgm_idx ON omz.docs_spaces USING gin (name %I.gin_trgm_ops)', s);
  END IF;
END $$;
