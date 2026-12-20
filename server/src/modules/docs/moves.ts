/**
 * Structure changes: sibling slots among the pages you can view, and moves of a page with its subtree.
 * A move that would widen who can read a page pins its former grants on it (`access_pinned`),
 * unless an admin asks to inherit.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";

import { OmzError, RowNotFound, json, jsonBody, serde, type AppState, type OmzEnv } from "../../core/index.ts";

import { Caller, Level } from "./caller.ts";
import * as acl from "./db/acl.ts";
import { audit, serdeUuid, type Tx } from "./db/index.ts";
import { levelRequired, pageNotFound } from "./error.ts";
import * as events from "./events.ts";
import { pathUuid } from "./http.ts";
import * as lock from "./moves/lock.ts";
import { BULK_TIMEOUT, Below, TREE_WRITE_TIMEOUT, beginPage, bound, busy, treeBusy } from "./moves/lock.ts";
import * as position from "./moves/position.ts";
import * as pageReads from "./page_reads.ts";
import type { PageSummary } from "./page_reads.ts";

export * as lock from "./moves/lock.ts";
export * as position from "./moves/position.ts";

/** Longest sibling key a page row holds. */
const MAX_KEY = 128;
/** Most siblings one renumber rewrites; a larger parent refuses the slot. */
export const RENUMBER_MAX = 5_000;

async function rows<T>(tx: Tx, sql: string, params: unknown[]): Promise<T[]> {
  return (await tx.unsafe(sql, params as never[])) as unknown as T[];
}

async function one<T>(tx: Tx, sql: string, params: unknown[]): Promise<T> {
  const found = (await tx.unsafe(sql, params as never[]).values()) as unknown as unknown[][];
  const row = found[0];
  if (row === undefined) {
    throw OmzError.db(new RowNotFound());
  }
  return row[0] as T;
}

/** Where a page goes: a space, a parent (null = top level) and the access list it would inherit there. */
export interface Placement {
  space_id: string;
  space_key: string;
  parent_id: string | null;
  acl_id: string;
}

/** The place under `parent` (null: the top) of space `space`, read inside `tx`; needs edit there. */
export async function placementIn(
  tx: Tx,
  caller: Caller,
  space: acl.SpaceAccess,
  parent: string | null,
): Promise<Placement> {
  if (parent === null) {
    space.require(Level.Edit);
    return { space_id: space.space_id, space_key: space.key, parent_id: null, acl_id: space.acl_id };
  }
  const p = await acl.pageIn(tx, caller, parent);
  if (p.space_id !== space.space_id) {
    throw OmzError.field("docs_parent_elsewhere", "parent_id", "Choose a page of this space");
  }
  p.require(Level.Edit);
  return { space_id: p.space_id, space_key: p.space_key, parent_id: parent, acl_id: p.acl_id };
}

function noSlot(): OmzError {
  return OmzError.domain(
    409,
    "docs_position_unavailable",
    "no position fits between those siblings",
    "Place the page next to another sibling, or at the end of the list.",
  );
}

/** A neighbour that is not a visible sibling there (hidden and unknown ids answer the same). */
export function notASibling(id: string): OmzError {
  return OmzError.badRequest("docs_not_a_sibling", `${id} is not a sibling there`);
}

/**
 * A position among `at`'s children the caller can view: after `after`, before `before`, else last. When no key
 * fits there the siblings get fresh keys first (keys only), or the slot is refused (409).
 */
export async function slot(
  tx: Tx,
  caller: Caller,
  at: Placement,
  [after, before]: [string | null, string | null],
  moving: string | null,
): Promise<string> {
  let sib = await visibleSiblings(tx, caller, at, moving);
  const key = keyBetween(sib, after, before);
  if (key !== null) {
    return key;
  }
  if ((await siblingCount(tx, at, moving)) > RENUMBER_MAX) {
    throw noSlot();
  }
  await renumber(tx, at, moving);
  sib = await visibleSiblings(tx, caller, at, moving);
  const again = keyBetween(sib, after, before);
  if (again === null) {
    throw noSlot();
  }
  return again;
}

/** A key between the neighbours of the slot, or null when none fits (or it would be too long). */
export function keyBetween(sib: [string, string][], after: string | null, before: string | null): string | null {
  const [lo, hi] = neighbours(sib, after, before);
  let key: string;
  try {
    key = position.between(lo, hi);
  } catch {
    return null;
  }
  return key.length <= MAX_KEY ? key : null;
}

/** The keys right before and after the slot among the visible siblings (id, position). */
export function neighbours(
  sib: [string, string][],
  after: string | null,
  before: string | null,
): [string | null, string | null] {
  const find = (id: string): number => {
    const i = sib.findIndex((s) => s[0] === id);
    if (i < 0) {
      throw notASibling(id);
    }
    return i;
  };
  const at = (i: number): string | null => sib[i]?.[1] ?? null;
  if (after !== null) {
    const i = find(after);
    return [at(i), at(i + 1)];
  }
  if (before !== null) {
    const i = find(before);
    return [i === 0 ? null : at(i - 1), at(i)];
  }
  return [sib.at(-1)?.[1] ?? null, null];
}

async function siblingCount(tx: Tx, at: Placement, moving: string | null): Promise<number> {
  return Number(
    await one<number>(
      tx,
      "SELECT count(*) FROM omz.docs_pages WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL AND id IS DISTINCT FROM $3",
      [at.space_id, at.parent_id, moving],
    ),
  );
}

/**
 * Fresh short keys for every live sibling under `at` except `moving`, in their order now.
 * Returns how many changed.
 */
export async function renumber(tx: Tx, at: Placement, moving: string | null): Promise<number> {
  const found = await rows<{ position: string; id: string }>(
    tx,
    "SELECT position, id FROM omz.docs_pages WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL AND id IS DISTINCT FROM $3 ORDER BY id FOR NO KEY UPDATE",
    [at.space_id, at.parent_id, moving],
  );
  const sorted = found.map((r) => [r.position, r.id] as const);
  sorted.sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
  const ids = sorted.map((r) => r[1]);
  const keys = position.manyAfter(null, null, ids.length);
  await tx.unsafe("SELECT set_config('docs.keys_only', 'on', true)");
  const done = await tx.unsafe(
    "UPDATE omz.docs_pages p SET position = n.key FROM unnest($1::uuid[], $2::text[]) AS n(id, key) WHERE p.id = n.id AND p.position IS DISTINCT FROM n.key",
    [ids, keys] as never[],
  );
  await tx.unsafe("SELECT set_config('docs.keys_only', 'off', true)");
  return done.count;
}

/** Byte order of ASCII keys and lowercase uuids, as Rust's `String`/`Uuid` `Ord`. */
function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function visibleSiblings(
  tx: Tx,
  caller: Caller,
  at: Placement,
  moving: string | null,
): Promise<[string, string][]> {
  const found = await rows<{ id: string; position: string }>(
    tx,
    "SELECT p.id, p.position FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id LEFT JOIN omz.docs_acl_levels($4) m ON m.acl_id = p.acl_id LEFT JOIN omz.docs_acl_levels($4) sl ON sl.acl_id = s.acl_id WHERE p.space_id = $1 AND p.parent_id IS NOT DISTINCT FROM $2 AND p.deleted_at IS NULL AND p.id IS DISTINCT FROM $3 AND ($5 OR sl.level = 4 OR m.level IS NOT NULL) ORDER BY p.position, p.id",
    [at.space_id, at.parent_id, moving, caller.keys(), caller.superAdmin()],
  );
  return found.map((r) => [r.id, r.position]);
}

/** `struct MoveIn` (`deny_unknown_fields`; `inherit` is `#[serde(default)]`). */
export const MoveInSchema = serde(
  z.strictObject({
    /** Destination space (default: the page's). */
    space_key: z.string().nullish(),
    /** The new parent; null or absent = the top of the space. */
    parent_id: serdeUuid().nullish(),
    after_id: serdeUuid().nullish(),
    before_id: serdeUuid().nullish(),
    /** Page admins: take the new place's access even when it is wider (default: former grants are pinned). */
    inherit: z.boolean().default(false),
  }),
  { name: "MoveIn" },
);

/** A page's request to move. */
export interface MoveIn {
  space_key: string | null;
  parent_id: string | null;
  after_id: string | null;
  before_id: string | null;
  inherit: boolean;
}

/** `MoveIn` from its parsed body, defaults filled in. */
export function moveIn(v: z.output<typeof MoveInSchema>): MoveIn {
  return {
    space_key: v.space_key ?? null,
    parent_id: v.parent_id ?? null,
    after_id: v.after_id ?? null,
    before_id: v.before_id ?? null,
    inherit: v.inherit,
  };
}

/** A moved or restored page at its new place, and whether its former grants were pinned on it. */
export type Placed = PageSummary & {
  /** True: the new place would have widened access, so the page kept its former grants (now restricted). */
  access_pinned: boolean;
};

function cycle(): OmzError {
  return OmzError.domain(
    409,
    "docs_move_cycle",
    "a page cannot move under itself",
    "Pick a parent outside the page's own subtree.",
  );
}

/** `docs.page_move`: move or reorder a page with its subtree. */
export async function pageMove(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const b = moveIn(await jsonBody(c, MoveInSchema));
  caller.write();
  let moved: [boolean, string, string];
  try {
    moved = await commitMove(state, caller, id, b, c.req.raw.signal);
  } catch (e) {
    throw busy(e);
  }
  const [pinned, from, to] = moved;
  await events.publishMoved(state, id, from, to);
  const placed: Placed = { ...(await pageReads.summary(state, caller, id)), access_pinned: pinned };
  return json(c, placed);
}

async function commitMove(
  state: AppState,
  caller: Caller,
  id: string,
  b: MoveIn,
  signal: AbortSignal,
): Promise<[boolean, string, string]> {
  let dest: string | null = null;
  if (b.space_key !== null) {
    const found = (await state.db().sql.unsafe("SELECT id FROM omz.docs_spaces WHERE key = $1", [
      b.space_key,
    ])) as unknown as { id: string }[];
    dest = found[0]?.id ?? null;
  }
  return await beginPage(state, caller, id, dest, async (tx, found) => {
    const a = acl.untrashed(found);
    a.require(Level.Edit);
    const space = await acl.spaceIn(tx, caller, b.space_key ?? a.space_key);
    if (space.space_id !== a.space_id && space.space_id !== dest) {
      throw treeBusy();
    }
    const at = await placementIn(tx, caller, space, b.parent_id);
    const sub = await lock.down(tx, id, Below.All);
    if (at.parent_id !== null) {
      const [contains, depth] = await lock.up(tx, at.parent_id, id);
      if (contains) {
        throw cycle();
      }
      lock.fits(depth, sub.height);
    }
    const access = await plan(tx, caller, a, at, sub.ids, b.inherit);
    const pos = await slot(tx, caller, at, [b.after_id, b.before_id], id);
    await relocate(tx, a, at, pos, sub.ids);
    await apply(tx, caller, id, access);
    await audit(tx, caller, "docs.page_moved", `page:${id}`, {
      pages: sub.ids.length,
      pinned: Access.pinned(access),
      space_id: at.space_id,
    });
    return [Access.pinned(access), a.space_id, at.space_id];
  }, signal);
}

async function relocate(tx: Tx, a: acl.PageAccess, at: Placement, pos: string, all: string[]): Promise<void> {
  await tx.unsafe("UPDATE omz.docs_pages SET parent_id = $2, position = $3, space_id = $4 WHERE id = $1", [
    a.page_id,
    at.parent_id,
    pos,
    at.space_id,
  ]);
  if (at.space_id !== a.space_id) {
    await bound(tx, BULK_TIMEOUT);
    await tx.unsafe("UPDATE omz.docs_pages SET space_id = $2 WHERE id = ANY($1)", [all, at.space_id] as never[]);
    await bound(tx, TREE_WRITE_TIMEOUT);
  }
}

/** What a relocated page's access becomes. */
export type Access =
  /** Restricted page: its own list travels with it. */
  | { kind: "Keep" }
  /** Takes this list (the new parent's or the space's). */
  | { kind: "Take"; acl: string }
  /** Becomes restricted with a copy of this (its former) list. */
  | { kind: "Pin"; acl: string };

export const Access = {
  Keep: { kind: "Keep" } as Access,
  Take: (list: string): Access => ({ kind: "Take", acl: list }),
  Pin: (from: string): Access => ({ kind: "Pin", acl: from }),
  pinned: (access: Access): boolean => access.kind === "Pin",
};

/** The lockout refusal: the change would leave the page without you as an admin. */
export function lockout(): OmzError {
  return OmzError.domain(
    409,
    "docs_access_lockout",
    "this would take away your own admin access",
    "Keep an admin grant for yourself, or ask a space admin to make the change.",
  );
}

/** Decides the page's access at `to` (under the tree lock) and checks the caller may do it. */
export async function plan(
  tx: Tx,
  caller: Caller,
  a: acl.PageAccess,
  to: Placement,
  subtree: string[],
  inherit: boolean,
): Promise<Access> {
  const found = await rows<{ acl_id: string; own_acl: boolean }>(
    tx,
    "SELECT acl_id, own_acl FROM omz.docs_pages WHERE id = $1 FOR NO KEY UPDATE",
    [a.page_id],
  );
  const row = found[0];
  if (row === undefined) {
    throw pageNotFound();
  }
  const { acl_id: aclId, own_acl: ownAcl } = row;
  const target = ownAcl ? aclId : to.acl_id;
  const [widens, admins] = await gained(tx, [aclId, a.space_id], [target, to.space_id]);
  if (admins) {
    await subtreeAdmin(tx, caller, subtree, a.space_id);
  }
  const admin = a.level === Level.Admin;
  const access = choose(ownAcl, inherit, admin, widens, [aclId, to.acl_id]);
  if (admin) {
    await keepsAdmin(tx, caller, access, aclId, to.space_id);
  }
  return access;
}

/** The access a page takes at its new place. */
export function choose(
  own: boolean,
  inherit: boolean,
  admin: boolean,
  widens: boolean,
  [from, to]: [string, string],
): Access {
  if (inherit && !admin) {
    throw levelRequired(Level.Admin);
  }
  if (own) {
    return Access.Keep;
  }
  return widens && !inherit ? Access.Pin(from) : Access.Take(to);
}

interface Gain {
  acl: boolean;
  admins: boolean;
}

async function gained(
  tx: Tx,
  [old, oldSpace]: [string, string],
  [next, newSpace]: [string, string],
): Promise<[boolean, boolean]> {
  const found = await rows<Gain>(
    tx,
    "WITH gained AS ( SELECT 'acl' AS via, g.principal, g.level FROM omz.docs_acl_grants g WHERE g.acl_id = $3 UNION ALL SELECT 'admins', g.principal, g.level FROM omz.docs_acl_grants g JOIN omz.docs_spaces s ON s.acl_id = g.acl_id WHERE s.id = $4 AND $4 <> $2 AND g.level = 4) SELECT coalesce(bool_or(n.via = 'acl'), false) AS acl, coalesce(bool_or(n.via = 'admins'), false) AS admins FROM gained n WHERE NOT EXISTS ( SELECT 1 FROM omz.docs_acl_grants h WHERE ((h.acl_id = $1 AND h.level >= n.level) OR (h.acl_id = (SELECT acl_id FROM omz.docs_spaces WHERE id = $2) AND h.level = 4)) AND (h.principal = n.principal OR h.principal = 'everyone'))",
    [old, oldSpace, next, newSpace],
  );
  const g = found[0];
  if (g === undefined) {
    throw OmzError.db(new RowNotFound());
  }
  return [g.acl, g.admins];
}

async function subtreeAdmin(tx: Tx, caller: Caller, pages: string[], space: string): Promise<void> {
  const ok = await one<boolean>(
    tx,
    "WITH sub AS (SELECT id, acl_id FROM omz.docs_pages WHERE id = ANY($1)) SELECT $3 OR EXISTS (SELECT 1 FROM omz.docs_spaces s JOIN omz.docs_acl_levels($2) l ON l.acl_id = s.acl_id WHERE s.id = $4 AND l.level = 4) OR NOT EXISTS (SELECT 1 FROM sub LEFT JOIN omz.docs_acl_levels($2) l ON l.acl_id = sub.acl_id WHERE coalesce(l.level, 0) < 4)",
    [pages, caller.keys(), caller.superAdmin(), space],
  );
  if (!ok) {
    throw levelRequired(Level.Admin);
  }
}

async function keepsAdmin(tx: Tx, caller: Caller, access: Access, current: string, space: string): Promise<void> {
  const list = access.kind === "Take" ? access.acl : current;
  const ok = await one<boolean>(
    tx,
    "SELECT $3 OR EXISTS (SELECT 1 FROM omz.docs_acl_levels($2) l WHERE l.acl_id = $1 AND l.level = 4) OR EXISTS (SELECT 1 FROM omz.docs_spaces s JOIN omz.docs_acl_levels($2) l ON l.acl_id = s.acl_id WHERE s.id = $4 AND l.level = 4)",
    [list, caller.keys(), caller.superAdmin(), space],
  );
  if (!ok) {
    throw lockout();
  }
}

/** Applies `access` to the page and every descendant that inherits from it. */
export async function apply(tx: Tx, caller: Caller, page: string, access: Access): Promise<void> {
  switch (access.kind) {
    case "Keep":
      return;
    case "Take":
      await lock.inherit(tx, page, access.acl);
      return;
    case "Pin": {
      const list = await one<string>(tx, "INSERT INTO omz.docs_acls DEFAULT VALUES RETURNING id", []);
      await tx.unsafe(
        "INSERT INTO omz.docs_acl_grants (acl_id, principal, level, label, granted_by) SELECT $1, g.principal, g.level, g.label, $3 FROM omz.docs_acl_grants g WHERE g.acl_id = $2",
        [list, access.acl, caller.personId()],
      );
      await tx.unsafe("UPDATE omz.docs_pages SET own_acl = true WHERE id = $1", [page]);
      await lock.inherit(tx, page, list);
      return;
    }
  }
}

/** The move route. */
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.post("/api/v1/docs/pages/:id/move", (c) => pageMove(c, state));
  return app;
}
