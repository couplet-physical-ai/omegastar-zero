/**
 * Page lists every surface shares.
 * Summaries by id decide access in SQL and null hidden parents.
 * Children come in sibling order, ancestors skip hidden ones, and descendants form the visible tree.
 */
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";

import {
  type AppState,
  type Executor,
  i32,
  json,
  ListQuery,
  listQuery,
  NIL_UUID,
  type OmzEnv,
  Page,
  queryParams,
  serde,
} from "../../core/index.ts";
import { Caller } from "./caller.ts";
import { page as aclPage } from "./db/acl.ts";
import { pageNotFound } from "./error.ts";
import { serdeUuid } from "./db/schemas.ts";
import { pathUuid } from "./http.ts";
import { MAX_DEPTH, MAX_DESCENDANTS } from "./limits.ts";
import { tooDeep } from "./moves/lock.ts";

/** A person as lists show them. */
export interface PersonRef {
  id: string;
  email: string;
  name: string;
  avatar_url: string | null;
}

/**
 * A `PersonRef` read out of a jsonb value (`SqlJson<PersonRef>`): the keys in struct order, extra keys dropped.
 * `null` (SQL NULL) stays null.
 */
export function personRefOf(v: unknown): PersonRef | null {
  if (v === null || v === undefined) return null;
  const o = v as { id: string; email: string; name: string; avatar_url?: string | null };
  return { id: o.id, email: o.email, name: o.name, avatar_url: o.avatar_url ?? null };
}

/** A page named in a path or a list of links. */
export interface PageRef {
  id: string;
  title: string;
  icon: string | null;
  space_key: string;
}

/** A page in lists. `parent_id` is null when the parent is hidden from you. */
export interface PageSummary {
  id: string;
  space_id: string;
  space_key: string;
  parent_id: string | null;
  position: string;
  title: string;
  icon: string | null;
  status: string;
  restricted: boolean;
  child_count: number;
  edited_at: string;
  updated_by: PersonRef | null;
  /** Absent unless asked for. */
  excerpt?: string;
}

interface SummaryRow {
  id: string;
  space_id: string;
  space_key: string;
  parent_id: string | null;
  position: string;
  title: string;
  icon: string | null;
  status: string;
  restricted: boolean;
  child_count: number;
  edited_at: string;
  updated_by: unknown;
  excerpt: string;
}

async function rows<T>(db: Executor, sql: string, params: unknown[]): Promise<T[]> {
  return (await db.unsafe(sql, params as never[])) as unknown as T[];
}

function summaryOf(r: SummaryRow, excerpt: boolean): PageSummary {
  const s: PageSummary = {
    id: r.id,
    space_id: r.space_id,
    space_key: r.space_key,
    parent_id: r.parent_id,
    position: r.position,
    title: r.title,
    icon: r.icon,
    status: r.status,
    restricted: r.restricted,
    child_count: Number(r.child_count),
    edited_at: r.edited_at,
    updated_by: personRefOf(r.updated_by),
  };
  if (excerpt) s.excerpt = r.excerpt;
  return s;
}

const SUMMARIES_SQL =
  "SELECT p.id, p.space_id, s.key AS space_key, " +
    "CASE WHEN pp.id IS NOT NULL AND ($2 OR pm.level IS NOT NULL OR coalesce(sl.level = 4, false)) " +
    "THEN p.parent_id END AS parent_id, " +
    "p.position, p.title, p.icon, p.status, p.own_acl AS restricted, " +
    "(SELECT count(*) FROM omz.docs_pages k LEFT JOIN omz.docs_acl_levels($1) km ON km.acl_id = k.acl_id " +
    "WHERE k.parent_id = p.id AND k.deleted_at IS NULL " +
    "AND ($2 OR km.level IS NOT NULL OR coalesce(sl.level = 4, false))) AS child_count, " +
    "p.edited_at, omz.docs_person_json(p.updated_by) AS updated_by, " +
    "left(p.content_text, 200) AS excerpt " +
    "FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
    "LEFT JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id " +
    "LEFT JOIN omz.docs_acl_levels($1) sl ON sl.acl_id = s.acl_id " +
    "LEFT JOIN omz.docs_pages pp ON pp.id = p.parent_id AND pp.deleted_at IS NULL " +
    "LEFT JOIN omz.docs_acl_levels($1) pm ON pm.acl_id = pp.acl_id " +
    "WHERE p.id = ANY($3) AND (p.deleted_at IS NULL OR $4) AND s.deleted_at IS NULL " +
    "AND (s.shared OR s.owner_id = $5) " +
    "AND ($2 OR m.level IS NOT NULL OR coalesce(sl.level = 4, false))";

/** Summaries of the visible pages among `ids`, in the order of `ids`; trashed ones only when `trashed`. */
export async function summariesOn(
  db: Executor,
  caller: Caller,
  ids: readonly string[],
  excerpt: boolean,
  trashed: boolean,
): Promise<PageSummary[]> {
  const found = await rows<SummaryRow>(db, SUMMARIES_SQL, [
    caller.keys(),
    caller.superAdmin(),
    [...ids],
    trashed,
    caller.personId(),
  ]);
  const byId = new Map<string, PageSummary>();
  for (const r of found) byId.set(r.id, summaryOf(r, excerpt));
  const out: PageSummary[] = [];
  for (const id of ids) {
    const s = byId.get(id);
    if (s !== undefined) {
      byId.delete(id);
      out.push(s);
    }
  }
  return out;
}

/** Summaries of the visible, live pages among `ids`, in the order of `ids`. */
export async function summaries(
  state: AppState,
  caller: Caller,
  ids: readonly string[],
  excerpt: boolean,
): Promise<PageSummary[]> {
  return summariesOn(state.db().sql, caller, ids, excerpt, false);
}

/** One visible page's summary (404 otherwise). */
export async function summary(state: AppState, caller: Caller, id: string): Promise<PageSummary> {
  const found = (await summaries(state, caller, [id], false)).pop();
  if (found === undefined) throw pageNotFound();
  return found;
}

/** `?limit=&cursor=` of a list. */
export class Paged {
  /** Page size, 1 to 200 (default 50). */
  limit: number | null;
  /** The `next_cursor` of the previous answer. */
  cursor: string | null;

  constructor(init: { limit?: number | null; cursor?: string | null } = {}) {
    this.limit = init.limit ?? null;
    this.cursor = init.cursor ?? null;
  }

  /** `Query<Paged>` of a request (core's `listQuery`: serde_urlencoded's texts and duplicate keys). */
  static extract(c: Context<OmzEnv>): Paged {
    const q = listQuery(c);
    return new Paged({ limit: q.limitParam ?? null, cursor: q.cursor ?? null });
  }

  list(): ListQuery {
    return new ListQuery({ limit: this.limit ?? undefined, cursor: this.cursor ?? undefined });
  }
}

/** One page of page summaries. */
export interface Summaries {
  items: PageSummary[];
  next_cursor: string | null;
}

/** The keyset key `(String, Uuid)` of children (`cursor_key::<(String, Uuid)>()`), the uuid lower-case hyphenated. */
export const StringUuidKey = z.tuple([z.string(), serdeUuid()]);

/** GET /api/v1/docs/pages/{id}/children (`docs.page_children`). */
export async function pageChildren(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const q = Paged.extract(c);
  caller.read();
  return json(c, await children(state, caller, id, q.list()));
}

/** Visible children of `id` in sibling order, keyset on (position, id). */
export async function children(state: AppState, caller: Caller, id: string, q: ListQuery): Promise<Summaries> {
  const a = await aclPage(state, caller, id);
  const [pos, after] = q.cursorKey(StringUuidKey) ?? ["", NIL_UUID];
  const found = await rows<{ id: string; position: string }>(
    state.db().sql,
    "SELECT p.id, p.position FROM omz.docs_pages p " +
      "LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id " +
      "WHERE p.parent_id = $1 AND p.deleted_at IS NULL AND ($3 OR m.level IS NOT NULL) " +
      "AND (p.position, p.id) > ($4 COLLATE \"C\", $5) " +
      "ORDER BY p.position, p.id LIMIT $6",
    [id, caller.keys(), a.sees_all, pos, after, q.fetch()],
  );
  const page = Page.fromRows(found, q, (r) => [r.position, r.id]);
  const ids = page.items.map((r) => r.id);
  return {
    items: await summaries(state, caller, ids, true),
    next_cursor: page.next_cursor,
  };
}

/** A page's path, root first. */
export interface Ancestors {
  /** Root first; ancestors you cannot view are skipped. */
  items: PageRef[];
}

/** GET /api/v1/docs/pages/{id}/ancestors (`docs.page_ancestors`). */
export async function pageAncestors(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.read();
  await aclPage(state, caller, id);
  const body: Ancestors = { items: await visibleAncestors(state, caller, id) };
  return json(c, body);
}

interface AncestorRow {
  id: string;
  space_key: string;
  depth: number;
  visible: boolean;
  title: string | null;
  icon: string | null;
}

/** Visible ancestors of `id`, root first (hidden ones carry no title out of SQL and are skipped). */
export async function visibleAncestors(state: AppState, caller: Caller, id: string): Promise<PageRef[]> {
  const found = await rows<AncestorRow>(
    state.db().sql,
    "WITH RECURSIVE up AS ( " +
      "SELECT p.parent_id AS id, 1 AS depth FROM omz.docs_pages p WHERE p.id = $1 " +
      "UNION ALL " +
      "SELECT p.parent_id, up.depth + 1 FROM omz.docs_pages p JOIN up ON p.id = up.id " +
      "WHERE p.parent_id IS NOT NULL AND up.depth < $4) " +
      "SELECT p.id, s.key AS space_key, up.depth, v.ok AS visible, " +
      "CASE WHEN v.ok THEN p.title END AS title, CASE WHEN v.ok THEN p.icon END AS icon " +
      "FROM up JOIN omz.docs_pages p ON p.id = up.id JOIN omz.docs_spaces s ON s.id = p.space_id " +
      "LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id " +
      "LEFT JOIN omz.docs_acl_levels($2) sl ON sl.acl_id = s.acl_id " +
      "CROSS JOIN LATERAL (SELECT p.deleted_at IS NULL " +
      "AND ($3 OR m.level IS NOT NULL OR coalesce(sl.level = 4, false)) AS ok) v " +
      "ORDER BY up.depth DESC",
    [id, caller.keys(), caller.superAdmin(), MAX_DEPTH],
  );
  if (found.some((r) => r.depth >= MAX_DEPTH)) throw tooDeep();
  return found
    .filter((r) => r.visible)
    .map((r) => ({ id: r.id, title: r.title ?? "", icon: r.icon, space_key: r.space_key }));
}

/** `?depth=`: levels below the page, 1 to 5 (default 1). */
export interface DepthQuery {
  depth: number | null;
}

/** `struct DepthQuery` as serde_urlencoded reads it. */
export const DepthQuerySchema = serde(z.object({ depth: i32().nullish() }), { name: "DepthQuery" }).transform(
  (q): DepthQuery => ({ depth: q.depth ?? null }),
);

/** A node of the descendants tree. */
export interface ChildNode {
  id: string;
  title: string;
  icon: string | null;
  /** Absent when the node has no visible children in the answer. */
  children?: ChildNode[];
}

/** The visible tree below a page. */
export interface Descendants {
  items: ChildNode[];
  /** Always null: the answer is capped at 500 nodes instead (see `truncated`). */
  next_cursor: string | null;
  truncated: boolean;
}

/** GET /api/v1/docs/pages/{id}/descendants (`docs.page_descendants`). */
export async function pageDescendants(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const q = queryParams(c, DepthQuerySchema);
  caller.read();
  const a = await aclPage(state, caller, id);
  const found = await rows<{ id: string; parent_id: string | null; title: string; icon: string | null }>(
    state.db().sql,
    "WITH RECURSIVE down AS ( " +
      "SELECT p.id, p.parent_id, p.position, p.title, p.icon, 1 AS depth FROM omz.docs_pages p " +
      "LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id " +
      "WHERE p.parent_id = $1 AND p.deleted_at IS NULL AND ($3 OR m.level IS NOT NULL) " +
      "UNION ALL " +
      "SELECT p.id, p.parent_id, p.position, p.title, p.icon, down.depth + 1 FROM omz.docs_pages p " +
      "JOIN down ON p.parent_id = down.id " +
      "LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id " +
      "WHERE p.deleted_at IS NULL AND down.depth < $4 AND ($3 OR m.level IS NOT NULL)) " +
      "SELECT id, parent_id, title, icon FROM down ORDER BY depth, position, id LIMIT $5",
    [id, caller.keys(), a.sees_all, Math.min(Math.max(q.depth ?? 1, 1), 5), MAX_DESCENDANTS + 1],
  );
  const truncated = found.length > MAX_DESCENDANTS;
  const flat: [string, string | null, ChildNode][] = found
    .slice(0, MAX_DESCENDANTS)
    .map((r) => [r.id, r.parent_id, { id: r.id, title: r.title, icon: r.icon }]);
  const body: Descendants = { items: nest(id, flat), next_cursor: null, truncated };
  return json(c, body);
}

/** The nested tree from (id, parent, node) rows already in display order. */
export function nest(root: string, flat: [string, string | null, ChildNode][]): ChildNode[] {
  const kids = new Map<string, ChildNode[]>();
  const order = flat.map(([id, p]) => [id, p] as const);
  const nodes = new Map<string, ChildNode>();
  for (const [id, , n] of flat) nodes.set(id, n);
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const [id, parent] = order[i] as readonly [string, string | null];
    const found = nodes.get(id);
    if (found === undefined) continue;
    nodes.delete(id);
    const mine = kids.get(id);
    kids.delete(id);
    const node: ChildNode = { id: found.id, title: found.title, icon: found.icon };
    if (mine !== undefined) node.children = mine.toReversed();
    const key = parent ?? root;
    const list = kids.get(key);
    if (list === undefined) kids.set(key, [node]);
    else list.push(node);
  }
  const top = kids.get(root) ?? [];
  kids.delete(root);
  return top.toReversed();
}

/** The routes of this file. */
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/pages/:id/children", (c) => pageChildren(c, state));
  app.get("/api/v1/docs/pages/:id/ancestors", (c) => pageAncestors(c, state));
  app.get("/api/v1/docs/pages/:id/descendants", (c) => pageDescendants(c, state));
  return app;
}
