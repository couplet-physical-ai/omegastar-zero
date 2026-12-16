-- The key of the space `given` names: a space's own key,
-- else the key of the space a v0.1 key was converted to (omz.docs_space_aliases), else `given` itself.
-- Every lookup of a space by key goes through it.
CREATE FUNCTION omz.docs_space_key(given text) RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  RETURN coalesce(
    (SELECT s.key FROM omz.docs_spaces s WHERE s.key = given),
    (SELECT s.key FROM omz.docs_space_aliases a JOIN omz.docs_spaces s ON s.id = a.space_id
      WHERE a.old_key = given),
    given);
