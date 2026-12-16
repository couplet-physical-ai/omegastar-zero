-- pg_trgm (trusted since PostgreSQL 13, in the standard contrib package) indexes fuzzy title, label and space-name
-- search. A database that cannot create it still migrates: search falls back to ILIKE, and every object that needs
-- pg_trgm is created only when the extension exists.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_trgm is not available, docs search uses ILIKE: %', SQLERRM;
END $$;

-- The schema pg_trgm is installed in, or null without it. Trigram objects name its operator classes and functions
-- through it, so an extension installed in another schema before this migration works too.
CREATE FUNCTION omz.docs_trgm_schema() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  RETURN (SELECT n.nspname::text FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
          WHERE e.extname = 'pg_trgm');

-- A version 7 UUID (RFC 9562): 48 bits of Unix milliseconds, 12 bits of sub-millisecond time, then random bits.
-- The values one session makes only increase: when the clock has not moved past the last value, the time part
-- counts up by one. PostgreSQL 18 ships uuidv7(); this keeps PostgreSQL 14 to 17 supported.
CREATE FUNCTION omz.docs_uuid_v7() RETURNS uuid
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  now_us bigint := (extract(epoch FROM clock_timestamp()) * 1000000)::bigint;
  tick bigint := (now_us / 1000) * 4096 + ((now_us % 1000) * 4096) / 1000;
  last bigint := coalesce(nullif(current_setting('omz_docs.uuid_v7_tick', true), ''), '0')::bigint;
BEGIN
  IF tick <= last THEN
    tick := last + 1;
  END IF;
  PERFORM set_config('omz_docs.uuid_v7_tick', tick::text, false);
  RETURN encode(substring(int8send(tick >> 12) FROM 3)
                || substring(int4send(28672 | (tick & 4095)::int) FROM 3)
                || substring(uuid_send(gen_random_uuid()) FROM 9), 'hex')::uuid;
END $$;

CREATE FUNCTION omz.docs_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- How docs shows a person: their name, or their email when the name is blank.
CREATE FUNCTION omz.docs_display_name(name text, email text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  RETURN coalesce(nullif(btrim(name), ''), email);
