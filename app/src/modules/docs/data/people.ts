// People by id (API.md §1, 2026-11-14): the bare person id that mentions and the search's `author` carry.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Input only (a /principals row → what a picker or filter hands on): `id`, else the uuid of a `person:<uuid>` key;
 *  null otherwise. Never the sublabel. */
export function personId(p: { principal?: string; id?: string | null }): string | null {
  if (p.id && UUID_RE.test(p.id)) return p.id;
  const rest = p.principal?.startsWith("person:") ? p.principal.slice(7) : null;
  return rest && UUID_RE.test(rest) ? rest : null;
}

/** A stored mention's id as everyone reads it (API.md §8 "Mention identity"): a bare uuid (lowercase, as the editor
 *  reads one), else absent (""). Nothing is unwrapped or upgraded on read: such a node names nobody, for the server too. */
export const mentionIdOf = (v: unknown): string => (typeof v === "string" && UUID_RE.test(v) ? v.toLowerCase() : "");

/** An id-less mention, in the editor's words too (views/inline NOT_LINKED): the same sentence everywhere. */
export const NOT_LINKED = "Not linked to a person, so no one is notified";
/** A mention whose id this reader can't look up (unknown, or refused): its stored label is all there is. */
export const NOT_CONFIRMED = "Omega Star can't confirm who this names";
/** A mention of someone not active in Omega Star (never a claim about employment): their name, nobody is told. */
export const NO_LONGER = "Not active in Omega Star, so no one is notified";

/** A query that is exactly a person id (the editor's person card asks by id): the lowercase id, else null. */
export const askedById = (q: string): string | null => (UUID_RE.test(q.trim()) ? q.trim().toLowerCase() : null);
