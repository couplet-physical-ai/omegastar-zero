/**
 * Trashing a page also trashes its live subtree under one `trash_root`. Restore the group together. Pin former grants
 * when restoring into a wider-access location. Permanent deletion retires the page IDs.
 */
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";

import {
  type AppState,
  type Executor,
  type ListQuery,
  type OmzEnv,
  OmzError,
  one,
  optional,
  Page,
  json,
  jsonBody,
  queryParams,
  serde,
} from "../../core/index.ts";
import { Caller, Level } from "./caller.ts";
import { type PageAccess, pageAnyIn, space as aclSpace, untrashed } from "./db/acl.ts";
import { audit, type Tx } from "./db/index.ts";
import { TimeUuidKey } from "./db/schemas.ts";
import { pageNotFound } from "./error.ts";
import { publishPurged, publishTree } from "./events.ts";
import { pathUuid } from "./http.ts";
import { pagesGone, pagesPurged } from "./live.ts";
import { BULK_TIMEOUT, Below, beginPage, bound, busy, down, TREE_WRITE_TIMEOUT } from "./moves/lock.ts";
import { apply, type Placed, type Placement, plan, slot } from "./moves.ts";
import { type PageSummary, Paged, type PersonRef, personRefOf, summariesOn, summary } from "./page_reads.ts";

/** A page sent to the trash. */
export interface Trashed {
  id: string;
  deleted_at: string;
  /** Pages of the group that you can view (the page itself included). */
  trashed: number;
}

/** Options of a restore. */
export interface RestoreIn {
  /** Page admins: take the landing place's access even when it is wider. */
  inherit: boolean | null;
}

/** `struct RestoreIn` (`deny_unknown_fields`). */
export const RestoreInSchema = serde(z.strictObject({ inherit: z.boolean().nullish() }), { name: "RestoreIn" }).transform((b): RestoreIn => ({ inherit: b.inherit ?? null }));

async function rows<T>(db: Executor, sql: string, params: unknown[]): Promise<T[]> {
  return (await db.unsafe(sql, params as never[])) as unknown as T[];
}

function notTrashed(): OmzError {
  return OmzError.domain(
    409,
    "docs_not_trashed",
    "that page is not in the trash",
    "Move it to the trash first (docs.page_trash); only trashed pages are restored or deleted forever.",
  );
}

/** DELETE /api/v1/docs/pages/{id} (`docs.page_trash`); mounted by `pages.ts`. */
export async function pageTrash(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.write();
  let trashed: Trashed;
  try {
    trashed = await commitTrash(state, caller, id, c.req.raw.signal);
  } catch (e) {
    throw busy(e);
  }
  return json(c, trashed);
}

async function commitTrash(state: AppState, c: Caller, id: string, signal: AbortSignal): Promise<Trashed> {
  const done = await beginPage(state, c, id, null, async (tx, found) => {
    const a = untrashed(found);
    a.require(Level.Edit);
    const ids = (await down(tx, id, Below.Live)).ids;
    const visible = one(
      await rows<{ count: number }>(
        tx,
        "SELECT count(*) FROM omz.docs_pages p LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id " +
          "WHERE p.id = ANY($1) AND ($3 OR m.level IS NOT NULL)",
        [ids, c.keys(), a.sees_all],
      ),
    ).count;
    await bound(tx, BULK_TIMEOUT);
    const at = one(
      await rows<{ coalesce: string }>(
        tx,
        "WITH t AS (UPDATE omz.docs_pages SET deleted_at = now(), deleted_by = $2, trash_root = $1 " +
          "WHERE id = ANY($3) RETURNING deleted_at) SELECT coalesce(max(deleted_at), now()) FROM t",
        [id, c.personId(), ids],
      ),
    ).coalesce;
    await bound(tx, TREE_WRITE_TIMEOUT);
    await audit(tx, c, "docs.page_trashed", `page:${id}`, { pages: ids.length });
    return { spaceId: a.space_id, at, visible: Number(visible), ids };
  }, signal);
  // The trash committed: live sockets of these pages stop writing and close 4404.
  await pagesGone(state, done.ids);
  await publishTree(state, done.spaceId, id, "trashed");
  return { id, deleted_at: done.at, trashed: done.visible };
}

/** POST /api/v1/docs/pages/{id}/restore (`docs.trash_restore`). */
export async function trashRestore(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  // `Option<Json<RestoreIn>>`: no Content-Type is None; any Content-Type is read as `Json` (415 / 400 / 422).
  const body = c.req.header("content-type") === undefined ? null : await jsonBody(c, RestoreInSchema);
  caller.write();
  const inherit = body?.inherit ?? false;
  let restored: [string, boolean];
  try {
    restored = await commitRestore(state, caller, id, inherit, c.req.raw.signal);
  } catch (e) {
    throw busy(e);
  }
  const [root, accessPinned] = restored;
  const placed: Placed = { ...(await summary(state, caller, root)), access_pinned: accessPinned };
  return json(c, placed);
}

async function commitRestore(
  state: AppState,
  c: Caller,
  id: string,
  inherit: boolean,
  signal: AbortSignal,
): Promise<[string, boolean]> {
  const done = await beginPage(state, c, id, null, async (tx, a) => {
    const ra = await groupRoot(tx, c, a);
    const at = await landing(tx, c, ra);
    const group = (
      await rows<{ id: string }>(tx, "SELECT id FROM omz.docs_pages WHERE trash_root = $1", [ra.page_id])
    ).map((r) => r.id);
    const access = await plan(tx, c, ra, at, group, inherit);
    await bound(tx, BULK_TIMEOUT);
    const n = (
      await tx.unsafe(
        "UPDATE omz.docs_pages SET deleted_at = NULL, deleted_by = NULL, trash_root = NULL WHERE trash_root = $1",
        [ra.page_id],
      )
    ).count;
    await bound(tx, TREE_WRITE_TIMEOUT);
    await apply(tx, c, ra.page_id, access);
    const pinned = access.kind === "Pin";
    await audit(tx, c, "docs.page_restored", `page:${ra.page_id}`, { pages: n, pinned });
    return { spaceId: at.space_id, root: ra.page_id, pinned };
  }, signal);
  await publishTree(state, done.spaceId, done.root, "restored");
  return [done.root, done.pinned];
}

async function groupRoot(tx: Tx, c: Caller, a: PageAccess): Promise<PageAccess> {
  if (!a.trashed) {
    throw notTrashed();
  }
  const root = one(
    await rows<{ trash_root: string | null }>(tx, "SELECT trash_root FROM omz.docs_pages WHERE id = $1", [
      a.page_id,
    ]),
  ).trash_root;
  if (root === null) {
    throw notTrashed();
  }
  let ra: PageAccess;
  try {
    ra = await pageAnyIn(tx, c, root);
  } catch (e) {
    if (e instanceof OmzError && e.kind === "not_found") throw pageNotFound();
    throw e;
  }
  ra.require(Level.Edit);
  return ra;
}

async function landing(tx: Tx, c: Caller, ra: PageAccess): Promise<Placement> {
  const parent = optional(
    await rows<{ id: string; acl_id: string }>(
      tx,
      "SELECT id, acl_id FROM omz.docs_pages WHERE id = $1 AND deleted_at IS NULL",
      [ra.parent_id],
    ),
  );
  if (parent !== undefined) {
    return { space_id: ra.space_id, space_key: ra.space_key, parent_id: parent.id, acl_id: parent.acl_id };
  }
  const spaceAcl = one(
    await rows<{ acl_id: string }>(tx, "SELECT acl_id FROM omz.docs_spaces WHERE id = $1", [ra.space_id]),
  ).acl_id;
  const at: Placement = { space_id: ra.space_id, space_key: ra.space_key, parent_id: null, acl_id: spaceAcl };
  const pos = await slot(tx, c, at, [null, null], ra.page_id);
  await tx.unsafe("UPDATE omz.docs_pages SET parent_id = NULL, position = $2 WHERE id = $1", [ra.page_id, pos]);
  return at;
}

/** DELETE /api/v1/docs/pages/{id}/forever (`docs.trash_purge`). */
export async function trashPurge(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.write();
  try {
    await commitPurge(state, caller, id, c.req.raw.signal);
  } catch (e) {
    throw busy(e);
  }
  return c.body(null, 204);
}

async function commitPurge(state: AppState, c: Caller, id: string, signal: AbortSignal): Promise<void> {
  const done = await beginPage(state, c, id, null, async (tx, a) => {
    if (!a.trashed) {
      throw notTrashed();
    }
    a.require(Level.Admin);
    const all = (await down(tx, id, Below.All)).ids;
    const viewers = await purgeViewers(tx, id);
    const live = one(
      await rows<{ count: number }>(
        tx,
        "SELECT count(*) FROM omz.docs_pages WHERE id = ANY($1) AND deleted_at IS NULL",
        [all],
      ),
    ).count;
    if (Number(live) > 0) {
      throw notTrashed();
    }
    await tx.unsafe("UPDATE omz.docs_spaces SET home_page_id = NULL WHERE home_page_id = ANY($1)", [all] as never[]);
    await bound(tx, BULK_TIMEOUT);
    await tx.unsafe("DELETE FROM omz.docs_pages WHERE id = ANY($1)", [all] as never[]);
    await tx.unsafe(
      "INSERT INTO omz.docs_purged_page_ids (id) SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING",
      [all] as never[],
    );
    await bound(tx, TREE_WRITE_TIMEOUT);
    await audit(tx, c, "docs.page_purged", `page:${id}`, { pages: all.length });
    return { spaceId: a.space_id, viewers, all };
  }, signal);
  pagesPurged(state, done.all);
  await publishPurged(state, done.spaceId, id, done.viewers);
}

// Who may hear the purge, read before the delete: a grant of view or more on the page's ACL, or a space admin.
async function purgeViewers(tx: Tx, id: string): Promise<string[]> {
  return (
    await rows<{ principal: string }>(
      tx,
      "SELECT DISTINCT g.principal FROM omz.docs_pages p " +
        "JOIN omz.docs_spaces s ON s.id = p.space_id AND s.deleted_at IS NULL " +
        "JOIN omz.docs_acl_grants g ON g.acl_id = p.acl_id OR (g.acl_id = s.acl_id AND g.level = $2) " +
        "WHERE p.id = $1 AND g.level >= $3",
      [id, Level.rank(Level.Admin), Level.rank(Level.View)],
    )
  ).map((r) => r.principal);
}

/** `?space=` of the trash list. */
export interface TrashFilter {
  /** Space key (required unless you are a server admin). */
  space: string | null;
}

export const TrashFilterSchema = serde(z.object({ space: z.string().nullish() }), { name: "TrashFilter" }).transform((f): TrashFilter => ({ space: f.space ?? null }));

/** A trash group's root page (the summary's fields come first, flattened). */
export type TrashItem = PageSummary & {
  deleted_at: string;
  deleted_by: PersonRef | null;
  /** Other pages of the group that you can view (they come back with it). */
  descendants: number;
};

/** One page of the trash. */
export interface TrashPage {
  items: TrashItem[];
  next_cursor: string | null;
}

interface Row {
  id: string;
  deleted_at: string;
  deleted_by: unknown;
  descendants: number;
}

/** GET /api/v1/docs/trash (`docs.trash_list`). */
export async function trashList(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const q = Paged.extract(c);
  const f = queryParams(c, TrashFilterSchema);
  caller.read();
  const page = await list(state, caller, q.list(), f);
  const body: TrashPage = { items: page.items, next_cursor: page.next_cursor };
  return json(c, body);
}

/** Trash groups, keyset on (`deleted_at`, id), newest first. */
export async function list(state: AppState, c: Caller, q: ListQuery, f: TrashFilter): Promise<Page<TrashItem>> {
  let space: string | null;
  if (f.space !== null) {
    space = (await aclSpace(state, c, f.space)).space_id;
  } else if (c.superAdmin()) {
    space = null;
  } else {
    throw OmzError.badRequest("docs_space_required", "add ?space=<key>: the trash is listed per space");
  }
  const key = q.cursorKey(TimeUuidKey);
  const at = key === undefined ? null : key[0];
  const after = key === undefined ? null : key[1];
  const found = await rows<Row>(
    state.db().sql,
    "SELECT p.id, p.deleted_at, omz.docs_person_json(p.deleted_by) AS deleted_by, " +
      "(SELECT count(*) FROM omz.docs_pages d LEFT JOIN omz.docs_acl_levels($1) dm ON dm.acl_id = d.acl_id " +
      "WHERE d.trash_root = p.id AND d.id <> p.id AND ($2 OR dm.level IS NOT NULL OR sl.level = 4)) " +
      "AS descendants " +
      "FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
      "LEFT JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id " +
      "LEFT JOIN omz.docs_acl_levels($1) sl ON sl.acl_id = s.acl_id " +
      "WHERE p.trash_root = p.id AND s.deleted_at IS NULL AND ($3::uuid IS NULL OR p.space_id = $3) " +
      "AND ($2 OR m.level IS NOT NULL OR sl.level = 4) AND (s.shared OR s.owner_id = $7) " +
      "AND ($4::timestamptz IS NULL OR (p.deleted_at, p.id) < ($4, $5::uuid)) " +
      "ORDER BY p.deleted_at DESC, p.id DESC LIMIT $6",
    [c.keys(), c.superAdmin(), space, at, after, q.fetch(), c.personId()],
  );
  const page = Page.fromRows(found, q, (r) => [r.deleted_at, r.id]);
  const ids = page.items.map((r) => r.id);
  const pages = new Map<string, PageSummary>();
  for (const p of await summariesOn(state.db().sql, c, ids, false, true)) pages.set(p.id, p);
  const items: TrashItem[] = [];
  for (const r of page.items) {
    const p = pages.get(r.id);
    if (p === undefined) continue;
    pages.delete(r.id);
    items.push({
      ...p,
      deleted_at: r.deleted_at,
      deleted_by: personRefOf(r.deleted_by),
      descendants: Number(r.descendants),
    });
  }
  return { items, next_cursor: page.next_cursor };
}

/** The routes of this file (`DELETE /pages/{id}` is mounted by `pages.ts`). */
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.post("/api/v1/docs/pages/:id/restore", (c) => trashRestore(c, state));
  app.delete("/api/v1/docs/pages/:id/forever", (c) => trashPurge(c, state));
  app.get("/api/v1/docs/trash", (c) => trashList(c, state));
  return app;
}
