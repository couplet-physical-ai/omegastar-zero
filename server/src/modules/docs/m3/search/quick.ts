/**
 * Quick find for the command palette and the page link picker.
 * It matches titles only, by prefix, by substring, and with `pg_trgm` by typo, over the pages the caller can view.
 * A hidden parent gives no title.
 */
import type { Context } from "hono";

import { type AppState, json, type OmzEnv } from "../../../../core/index.ts";

import { Caller } from "../../caller.ts";
import { likeEscape } from "../../principals.ts";
import { type QuickQuery, quickQuery } from "./params.ts";
import { cancellable, Trigrams } from "./sql.ts";

export interface QuickHit {
  id: string;
  title: string;
  icon: string | null;
  space_key: string;
  space_name: string;
  /** Null when the page is top level or its parent is hidden from you */
  parent_title: string | null;
  edited_at: string;
}

export interface Quick {
  items: QuickHit[];
}

/** `GET /api/v1/docs/search/quick` (`docs.quick_find`). */
export async function quickGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const query = quickQuery(c);
  caller.read();
  // axum drops the handler when the client goes away: the statement is cancelled with it.
  return json(c, await quick(state, caller, query, c.req.raw.signal));
}

/** `GET /api/v1/docs/quick`: the same find under its older path. */
export async function quickAlias(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  return quickGet(c, state);
}

/** The find behind `GET /api/v1/docs/search/quick`. */
export async function quick(
  state: AppState,
  caller: Caller,
  query: QuickQuery,
  signal?: AbortSignal,
): Promise<Quick> {
  const sql = state.db().sql;
  const raw = query.q === null ? "" : query.q.trim();
  const trigrams = await Trigrams.detect(sql);
  const [typo, likeness] =
    trigrams.schema === null
      ? ["false", "0::float8"]
      : [`$1 OPERATOR(${trigrams.schema}.<%) p.title`, `${trigrams.schema}.word_similarity($1, p.title)`];
  const text =
    "SELECT p.id, p.title, p.icon, s.key AS space_key, s.name AS space_name, " +
    "CASE WHEN $3 OR pm.level IS NOT NULL OR sl.level = 4 THEN pp.title END AS parent_title, p.edited_at " +
    "FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
    "LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id " +
    "LEFT JOIN omz.docs_acl_levels($2) sl ON sl.acl_id = s.acl_id " +
    "LEFT JOIN omz.docs_pages pp ON pp.id = p.parent_id AND pp.deleted_at IS NULL " +
    "LEFT JOIN omz.docs_acl_levels($2) pm ON pm.acl_id = pp.acl_id " +
    "WHERE p.deleted_at IS NULL AND s.deleted_at IS NULL AND ($3 OR m.level IS NOT NULL OR sl.level = 4) " +
    "AND (s.shared OR s.owner_id = $7) AND ($4::text IS NULL OR s.key = $4) " +
    `AND ($1 = '' OR p.title ILIKE '%' || $5 || '%' OR ${typo}) ` +
    "ORDER BY ($1 <> '' AND p.title ILIKE $5 || '%') DESC, ($1 <> '' AND p.title ILIKE '%' || $5 || '%') DESC, " +
    `${likeness} DESC, p.status = 'current' DESC, p.edited_at DESC, p.id DESC ` +
    "LIMIT $6";
  const limit = Math.min(Math.max(query.limit ?? 10, 1), 20);
  const rows = (await cancellable(sql.unsafe(text, [
    raw,
    caller.keys(),
    caller.superAdmin(),
    query.space,
    likeEscape(raw),
    limit,
    caller.personId(),
  ] as never[]), signal)) as unknown as QuickHit[];
  const items = rows.map((row) => ({
    id: row.id,
    title: row.title,
    icon: row.icon,
    space_key: row.space_key,
    space_name: row.space_name,
    parent_title: row.parent_title,
    edited_at: row.edited_at,
  }));
  return { items };
}
