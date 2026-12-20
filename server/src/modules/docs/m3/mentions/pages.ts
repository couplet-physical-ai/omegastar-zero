/**
 * The pages `mentions.search` offers, decided by docs' own read rule.
 * Docs registers [`searchPages`] with the mentions module when it starts, so the rule lives in one place.
 */

import { type Actor, type AppState, OmzError } from "../../../../core/index.ts";
import { type PageHit, type PageQuery, pages } from "../../../mentions/index.ts";

import { Caller, Origin } from "../../caller.ts";
import { READ } from "../../level.ts";

/**
 * Untrashed pages in live spaces that the caller may read, as every docs list decides it.
 * The page's own list grants any level, the space's list grants admin, or the caller is a server admin.
 * Personal spaces stay their owner's, even for a server admin.
 * Every word pattern must match the title. Titles starting with the prefix come first, then the newest.
 */
const PAGES_SQL =
  "SELECT p.id, p.title AS label, s.name AS detail " +
  "FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
  "LEFT JOIN omz.docs_acl_levels($6) m ON m.acl_id = p.acl_id " +
  "LEFT JOIN omz.docs_acl_levels($6) sl ON sl.acl_id = s.acl_id " +
  "WHERE p.deleted_at IS NULL AND s.deleted_at IS NULL AND (s.shared OR s.owner_id = $5) " +
  "AND ($7 OR m.level IS NOT NULL OR sl.level = 4) " +
  "AND NOT EXISTS (SELECT 1 FROM unnest($1::text[]) w WHERE NOT p.title ILIKE w) " +
  "ORDER BY lower(p.title) LIKE $2 DESC, p.updated_at DESC, p.id " +
  "LIMIT $3 OFFSET $4";

/** The pages matching `query` that `actor` may read; none when docs refuses the reader. */
export async function searchPages(state: AppState, actor: Actor, query: PageQuery): Promise<PageHit[]> {
  if (!actor.can(READ)) return [];
  let caller: Caller;
  try {
    caller = await Caller.resolve(state, actor, Origin.Direct);
  } catch (error) {
    // No person, or one People does not list as active: docs reads nothing for them.
    if (error instanceof OmzError && error.status() === 403) return [];
    throw error;
  }
  const rows = await state
    .db()
    .sql.unsafe<PageHit[]>(PAGES_SQL, [
      [...query.words],
      query.prefix,
      query.take,
      query.offset,
      caller.personId(),
      [...caller.keys()],
      caller.superAdmin(),
    ]);
  return rows.map((row) => ({ id: row.id, label: row.label, detail: row.detail }));
}

/** Hands [`searchPages`] to the mentions module. */
export function register(state: AppState): void {
  pages.register(state, searchPages);
}
