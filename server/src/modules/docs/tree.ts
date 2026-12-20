/**
 * `docs.page_list`: the visible page tree of a space, which the sidebar reads.
 * A hidden page's child hangs under its nearest visible ancestor, marked `detached`.
 * `tree_rev` and the `ETag` hash only what this caller sees.
 */
import { createHash } from "node:crypto";

import { type Context, Hono } from "hono";

import { z } from "zod";

import { type AppState, jsonText, type OmzEnv, one, queryParams, serde } from "../../core/index.ts";
import { Caller, type Level } from "./caller.ts";
import * as acl from "./db/acl.ts";
import type { SpaceAccess } from "./db/acl.ts";
import { pathString } from "./http.ts";
import { MAX_DEPTH, MAX_TREE_PAGES } from "./limits.ts";

/** The space a tree belongs to. */
export interface TreeSpace {
  id: string;
  key: string;
  name: string;
  icon: string | null;
  home_page_id: string | null;
  my_level: Level | null;
}

/** One page of the tree. */
export interface TreeNode {
  id: string;
  parent_id: string | null;
  position: string;
  title: string;
  icon: string | null;
  child_count: number;
  restricted: boolean;
  /** Its real parent is hidden from you; it hangs under the nearest visible ancestor. */
  detached: boolean;
  status: string;
}

/** A space's visible tree, whole. */
export interface Tree {
  space: TreeSpace;
  /** A hash of the tree as you see it (0..2^53): equal values mean the same tree. */
  tree_rev: number;
  /** Sorted by (`parent_id`, position). */
  items: TreeNode[];
  /** Always null: the tree comes whole. */
  next_cursor: string | null;
  /** True when the space holds more than the cap and the rest was left out. */
  truncated: boolean;
}

export interface TreeQuery {
  /** `archived` also lists archived pages. */
  include: string | null;
}

/** `Query<TreeQuery>`. */
export const TreeQuery = serde(z.object({ include: z.string().nullish() }), { name: "TreeQuery" }).transform(
  (q): TreeQuery => ({ include: q.include ?? null }),
);

/** `docs.page_list`: the whole visible tree of a space; `ETag` and 304. */
export async function pageList(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const key = pathString(c, "key");
  const q = queryParams(c, TreeQuery);
  caller.read();
  const a = await acl.space(state, caller, key);
  const tree = await build(state, caller, a, q.include === "archived");
  const body = jsonText(tree);
  const tag = acl.etag([new TextEncoder().encode(body)]);
  const headers = new Headers(acl.cacheHeaders(tag));
  if (acl.notModified(c.req.raw.headers, tag)) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("content-type", "application/json");
  return new Response(body, { status: 200, headers });
}

/** A tree row as read (exported for tests). */
export interface Row {
  id: string;
  parent_id: string | null;
  position: string;
  title: string | null;
  icon: string | null;
  restricted: boolean;
  status: string;
  visible: boolean;
}

/** The visible tree of space `a`. */
export async function build(state: AppState, c: Caller, a: SpaceAccess, includeArchived: boolean): Promise<Tree> {
  const sql = state.db().sql;
  let rows = (await sql.unsafe(
    "SELECT p.id, p.parent_id, p.position, " +
      "CASE WHEN $3 OR m.level IS NOT NULL THEN p.title END AS title, " +
      "CASE WHEN $3 OR m.level IS NOT NULL THEN p.icon END AS icon, " +
      "p.own_acl AS restricted, p.status, ($3 OR m.level IS NOT NULL) AS visible " +
      "FROM omz.docs_pages p LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id " +
      "WHERE p.space_id = $1 AND p.deleted_at IS NULL AND ($4 OR p.status = 'current') " +
      "ORDER BY p.id LIMIT $5",
    [a.space_id, [...c.keys()], a.sees_all, includeArchived, MAX_TREE_PAGES + 1],
  )) as unknown as Row[];
  const truncated = rows.length > MAX_TREE_PAGES;
  rows = rows.slice(0, MAX_TREE_PAGES);
  const head = one(
    (await sql.unsafe("SELECT name, icon, home_page_id FROM omz.docs_spaces WHERE id = $1", [
      a.space_id,
    ])) as unknown as { name: string; icon: string | null; home_page_id: string | null }[],
  );
  const home = head.home_page_id;
  const homePageId = home !== null && rows.some((r) => r.id === home && r.visible) ? home : null;
  const space: TreeSpace = {
    id: a.space_id,
    key: a.key,
    name: head.name,
    icon: head.icon,
    home_page_id: homePageId,
    my_level: a.level,
  };
  const items = arrange(rows);
  return {
    space,
    tree_rev: rev(space, items),
    items,
    next_cursor: null,
    truncated,
  };
}

/** 53 bits of a SHA-256 over the visible tree (exact in a JS number). */
export function rev(space: TreeSpace, nodes: TreeNode[]): number {
  const h = createHash("sha256");
  h.update(jsonText(space), "utf8");
  h.update(jsonText(nodes), "utf8");
  const digest = h.digest();
  return Number(digest.readBigUInt64LE(0) & ((1n << 53n) - 1n));
}

/** Byte order of UTF-8 strings, as Rust's `String` `Ord`. */
function cmpBytes(a: string, b: string): number {
  if (a === b) return 0;
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** `Option<Uuid>` order: None first, then by bytes (= lower-case hex order). */
function cmpOptUuid(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

type Info = Map<string, [string | null, boolean]>;

/** The visible nodes with their visible parents and child counts, sorted by (`parent_id`, position, id). */
export function arrange(rows: Row[]): TreeNode[] {
  const info: Info = new Map(rows.map((r) => [r.id, [r.parent_id, r.visible]]));
  const nodes = rows.filter((r) => r.visible).map((r) => node(r, info));
  const counts = new Map<string, number>();
  for (const n of nodes) {
    if (n.parent_id !== null) {
      counts.set(n.parent_id, (counts.get(n.parent_id) ?? 0) + 1);
    }
  }
  for (const n of nodes) {
    n.child_count = counts.get(n.id) ?? 0;
  }
  nodes.sort(
    (a, b) => cmpOptUuid(a.parent_id, b.parent_id) || cmpBytes(a.position, b.position) || cmpOptUuid(a.id, b.id),
  );
  return nodes;
}

function node(r: Row, info: Info): TreeNode {
  const parent = visibleAncestor(r.parent_id, info);
  return {
    id: r.id,
    parent_id: parent,
    position: r.position,
    title: r.title ?? "",
    icon: r.icon,
    child_count: 0,
    restricted: r.restricted,
    detached: parent !== r.parent_id,
    status: r.status,
  };
}

function visibleAncestor(start: string | null, info: Info): string | null {
  let cur = start;
  for (let i = 0; i <= MAX_DEPTH; i += 1) {
    if (cur === null) return null;
    const entry = info.get(cur);
    if (entry === undefined) return null;
    const [parent, visible] = entry;
    if (visible) return cur;
    cur = parent;
  }
  return null;
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/spaces/:key/tree", (c) => pageList(c, state));
  return app;
}
