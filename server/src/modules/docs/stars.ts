/**
 * Stars: pages and spaces a person marks to find again (`docs.favorite_*` keep their v0.1 ids), listed newest
 * first and only while the caller can still view them.
 */
import { type Context, Hono } from "hono";

import {
  type AppState,
  ListQuery,
  listQuery,
  type OmzEnv,
  OmzError,
  one,
  Page,
  json,
} from "../../core/index.ts";
import { Caller } from "./caller.ts";
import * as acl from "./db/acl.ts";
import { audit, begin, type Tx } from "./db/index.ts";
import { pageNotFound } from "./error.ts";
import { pathString, pathUuid } from "./http.ts";
import * as pageReads from "./page_reads.ts";
import type { PageSummary } from "./page_reads.ts";
import { timeUuidKey } from "./recent.ts";
import * as spaces from "./spaces.ts";
import type { Space } from "./spaces.ts";

/** Whether the target is starred now. */
export interface Starred {
  starred: boolean;
}

/** One starred page or space. */
export interface StarredItem {
  /** page | space */
  kind: string;
  page: PageSummary | null;
  space: Space | null;
  starred_at: string;
}

/** One page of stars. */
export interface StarredPage {
  items: StarredItem[];
  next_cursor: string | null;
}

/** `docs.favorite_add`: star a page. */
export async function favoriteAdd(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.read();
  return json(c, await setPage(state, caller, id, true));
}

/** `docs.favorite_remove`: unstar a page. */
export async function favoriteRemove(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.read();
  return json(c, await setPage(state, caller, id, false));
}

async function setPage(state: AppState, c: Caller, id: string, on: boolean): Promise<Starred> {
  return await begin(state, async (tx) => {
    const a = await acl.pageAnyIn(tx, c, id);
    if (on && a.trashed) {
      throw pageNotFound();
    }
    const action = on ? "docs.page_starred" : "docs.page_unstarred";
    return await mark(tx, c, ["page", id], action, on);
  });
}

/** `docs.space_star`: star a space. */
export async function spaceStar(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const key = pathString(c, "key");
  caller.read();
  return json(c, await setSpace(state, caller, key, true));
}

/** `docs.space_unstar`: unstar a space. */
export async function spaceUnstar(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const key = pathString(c, "key");
  caller.read();
  return json(c, await setSpace(state, caller, key, false));
}

async function setSpace(state: AppState, c: Caller, key: string, on: boolean): Promise<Starred> {
  return await begin(state, async (tx) => {
    const a = await acl.spaceIn(tx, c, key);
    const action = on ? "docs.space_starred" : "docs.space_unstarred";
    return await mark(tx, c, ["space", a.space_id], action, on);
  });
}

/** Stars or unstars inside `tx` (committed by the caller's `begin`). */
async function mark(tx: Tx, c: Caller, [kind, id]: [string, string], action: string, on: boolean): Promise<Starred> {
  await tx.unsafe(
    "WITH gone AS (DELETE FROM omz.docs_stars " +
      "WHERE NOT $4 AND person_id = $1 AND target_kind = $2 AND target_id = $3) " +
      "INSERT INTO omz.docs_stars (person_id, target_kind, target_id) SELECT $1, $2, $3 WHERE $4 " +
      "ON CONFLICT DO NOTHING",
    [c.personId(), kind, id, on],
  );
  await audit(tx, c, action, `${kind}:${id}`, {});
  return { starred: on };
}

const VISIBLE =
  "CASE WHEN x.target_kind = 'page' THEN EXISTS ( " +
  "SELECT 1 FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
  "LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id " +
  "LEFT JOIN omz.docs_acl_levels($2) sl ON sl.acl_id = s.acl_id " +
  "WHERE p.id = x.target_id AND p.deleted_at IS NULL AND s.deleted_at IS NULL " +
  "AND (s.shared OR s.owner_id = $1) AND ($3 OR m.level IS NOT NULL OR sl.level = 4)) " +
  "ELSE EXISTS ( " +
  "SELECT 1 FROM omz.docs_spaces s LEFT JOIN omz.docs_acl_levels($2) sl ON sl.acl_id = s.acl_id " +
  "WHERE s.id = x.target_id AND s.deleted_at IS NULL AND (s.shared OR s.owner_id = $1) " +
  "AND ($3 OR sl.level IS NOT NULL OR EXISTS ( " +
  "SELECT 1 FROM omz.docs_pages p JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id " +
  "WHERE p.space_id = s.id AND p.deleted_at IS NULL))) END";

interface StarRow {
  kind: string;
  id: string;
  at: string;
}

/** `docs.favorites_list`: your starred pages and spaces. */
export async function favoritesList(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const q = listQuery(c);
  caller.read();
  const page = await starred(state, caller, q);
  const body: StarredPage = { items: page.items, next_cursor: page.next_cursor };
  return json(c, body);
}

/** The caller's stars, newest first, keyset on (`starred_at`, id). */
export async function starred(state: AppState, c: Caller, q: ListQuery): Promise<Page<StarredItem>> {
  const key = q.cursorKey<[string, string]>(timeUuidKey);
  const at = key === undefined ? null : key[0];
  const after = key === undefined ? null : key[1];
  const sql =
    "SELECT x.target_kind AS kind, x.target_id AS id, x.created_at AS at FROM omz.docs_stars x " +
    "WHERE x.person_id = $1 AND ($4::timestamptz IS NULL OR (x.created_at, x.target_id) < ($4, $5::uuid)) " +
    `AND ${VISIBLE} ORDER BY x.created_at DESC, x.target_id DESC LIMIT $6`;
  const rows = (await state
    .db()
    .sql.unsafe(sql, [c.personId(), [...c.keys()], c.superAdmin(), at, after, q.fetch()])) as unknown as StarRow[];
  const paged = Page.fromRows(rows, q, (r) => [r.at, r.id]);
  return {
    items: await hydrate(state, c, paged.items),
    next_cursor: paged.next_cursor,
  };
}

async function hydrate(state: AppState, c: Caller, rows: StarRow[]): Promise<StarredItem[]> {
  const ids = rows.filter((r) => r.kind === "page").map((r) => r.id);
  const pages = new Map<string, PageSummary>(
    (await pageReads.summaries(state, c, ids, false)).map((p: PageSummary) => [p.id, p]),
  );
  const out: StarredItem[] = [];
  for (const r of rows) {
    let page: PageSummary | null = null;
    let space: Space | null = null;
    if (r.kind === "page") {
      page = pages.get(r.id) ?? null;
      pages.delete(r.id);
    } else {
      space = await spaceOf(state, c, r.id);
    }
    if (page !== null || space !== null) {
      out.push({ kind: r.kind, page, space, starred_at: r.at });
    }
  }
  return out;
}

async function spaceOf(state: AppState, c: Caller, id: string): Promise<Space | null> {
  try {
    return await spaces.fetch(state, c, id);
  } catch (e) {
    if (e instanceof OmzError && e.kind === "not_found") {
      return null;
    }
    throw e;
  }
}

/** How many of the caller's stars point at pages and spaces it can view now. */
export async function visibleCount(state: AppState, c: Caller): Promise<number> {
  const sql = `SELECT count(*) FROM omz.docs_stars x WHERE x.person_id = $1 AND ${VISIBLE}`;
  const row = one(
    (await state.db().sql.unsafe(sql, [c.personId(), [...c.keys()], c.superAdmin()])) as unknown as {
      count: number | string | bigint;
    }[],
  );
  return Number(row.count);
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.put("/api/v1/docs/pages/:id/star", (c) => favoriteAdd(c, state));
  app.delete("/api/v1/docs/pages/:id/star", (c) => favoriteRemove(c, state));
  app.put("/api/v1/docs/spaces/:key/star", (c) => spaceStar(c, state));
  app.delete("/api/v1/docs/spaces/:key/star", (c) => spaceUnstar(c, state));
  app.get("/api/v1/docs/starred", (c) => favoritesList(c, state));
  return app;
}
