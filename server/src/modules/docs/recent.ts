/**
 * Recent pages: the pages a person visited or edited lately (`omz.docs_visits`), newest first, only pages they can
 * view now, so a page they lost access to never shows up.
 */
import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  type AppState,
  bool,
  type Executor,
  ListQuery,
  listQuery,
  type OmzEnv,
  Page,
  json,
  queryParams,
  serde,
} from "../../core/index.ts";
import { Caller } from "./caller.ts";
import * as acl from "./db/acl.ts";
import * as pageReads from "./page_reads.ts";
import type { PageSummary } from "./page_reads.ts";
import { TimeUuidKey } from "./db/schemas.ts";

export interface RecentFilter {
  /** Only pages of this space (its key). */
  space: string | null;
  /** true = only pages you edited, by edit time. */
  edited: boolean | null;
}

/** A recent page: its summary (flattened) plus when you last visited (or, with `edited=true`, edited) it. */
export type Visit = PageSummary & { visited_at: string };

/** One page of recent pages. */
export interface VisitPage {
  items: Visit[];
  next_cursor: string | null;
}

/** `struct RecentFilter` as serde_urlencoded reads it: unknown keys ignored, absent fields null. */
export const RecentFilter = serde(
  z.object({ space: z.string().nullish(), edited: bool().nullish() }),
  { name: "RecentFilter" },
).transform((f): RecentFilter => ({ space: f.space ?? null, edited: f.edited ?? null }));

export { TimeUuidKey };

/** [`TimeUuidKey`] under its older name (a check for core's `ListQuery.cursorKey`). */
export const timeUuidKey = TimeUuidKey;

/** `docs.recent_list`: the pages you visited or edited lately. */
export async function recentList(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const q = listQuery(c);
  const f = queryParams(c, RecentFilter);
  caller.read();
  const page = await recent(state, caller, q, f);
  const body: VisitPage = { items: page.items, next_cursor: page.next_cursor };
  return json(c, body);
}

/** The caller's recent pages, keyset on (`visited_at`, id), newest first. */
export async function recent(state: AppState, c: Caller, q: ListQuery, f: RecentFilter): Promise<Page<Visit>> {
  const space = f.space === null ? null : (await acl.space(state, c, f.space)).space_id;
  const key = q.cursorKey<[string, string]>(timeUuidKey);
  const at = key === undefined ? null : key[0];
  const after = key === undefined ? null : key[1];
  const rows = (await state.db().sql.unsafe(
    "SELECT r.id, r.at FROM ( " +
      "SELECT v.page_id AS id, " +
      "CASE WHEN $5 THEN v.edited_at ELSE greatest(v.visited_at, v.edited_at) END AS at " +
      "FROM omz.docs_visits v JOIN omz.docs_pages p ON p.id = v.page_id " +
      "JOIN omz.docs_spaces s ON s.id = p.space_id " +
      "LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id " +
      "LEFT JOIN omz.docs_acl_levels($2) sl ON sl.acl_id = s.acl_id " +
      "WHERE v.person_id = $1 AND p.deleted_at IS NULL AND s.deleted_at IS NULL " +
      "AND ($3 OR m.level IS NOT NULL OR sl.level = 4) AND (s.shared OR s.owner_id = $1) " +
      "AND ($4::uuid IS NULL OR p.space_id = $4) AND (NOT $5 OR v.edited_at IS NOT NULL)) r " +
      "WHERE $6::timestamptz IS NULL OR (r.at, r.id) < ($6, $7::uuid) " +
      "ORDER BY r.at DESC, r.id DESC LIMIT $8",
    [c.personId(), [...c.keys()], c.superAdmin(), space, f.edited ?? false, at, after, q.fetch()],
  )) as unknown as { id: string; at: string }[];
  const paged = Page.fromRows(rows, q, (r) => [r.at, r.id]);
  const ids = paged.items.map((r) => r.id);
  const pages = new Map<string, PageSummary>(
    (await pageReads.summaries(state, c, ids, false)).map((p: PageSummary) => [p.id, p]),
  );
  const items: Visit[] = [];
  for (const r of paged.items) {
    const page = pages.get(r.id);
    if (page === undefined) continue;
    pages.delete(r.id);
    items.push({ ...page, visited_at: r.at });
  }
  return { items, next_cursor: paged.next_cursor };
}

/** Records a visit (or, with `edited`, an edit) of `page` by `person`. */
export async function record(db: Executor, person: string, page: string, edited: boolean): Promise<void> {
  await db.unsafe(
    "INSERT INTO omz.docs_visits (person_id, page_id, edited_at) VALUES ($1, $2, CASE WHEN $3 THEN now() END) " +
      "ON CONFLICT (person_id, page_id) DO UPDATE SET " +
      "visited_at = CASE WHEN $3 THEN omz.docs_visits.visited_at ELSE now() END, " +
      "visits = omz.docs_visits.visits + CASE WHEN $3 THEN 0 ELSE 1 END, " +
      "edited_at = CASE WHEN $3 THEN now() ELSE omz.docs_visits.edited_at END",
    [person, page, edited],
  );
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/recent", (c) => recentList(c, state));
  return app;
}
