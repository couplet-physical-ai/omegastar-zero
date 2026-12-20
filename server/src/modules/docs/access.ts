/**
 * Sharing: a space's access list (what every unrestricted page inherits) and a page's restriction (its own list,
 * inherited by its unrestricted descendants), read and replaced. Sockets whose level changed are re-checked.
 */
import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  type AppState,
  type Executor,
  json,
  logger,
  OmzError,
  type OmzEnv,
  readJson,
  RowNotFound,
  serde,
} from "../../core/index.ts";

import { Caller, Level } from "./caller.ts";
import * as acl from "./db/acl.ts";
import type { PageAccess, SpaceAccess } from "./db/acl.ts";
import * as grants from "./db/grants.ts";
import type { Grant } from "./db/grants.ts";
import { audit, type Tx } from "./db/index.ts";
import { GrantInSchema } from "./db/schemas.ts";
import { publish } from "./events.ts";
import { pathString, pathUuid } from "./http.ts";
import * as live from "./live.ts";
import type { SpaceRef } from "./me.ts";
import { beginPage, beginSpace, busy, inherit } from "./moves/lock.ts";
import * as pageReads from "./page_reads.ts";
import type { PageRef } from "./page_reads.ts";
import * as share from "./share.ts";
import { adminOf } from "./spaces.ts";

const log = logger("omz_docs::access");

type Grants = [string, Level][];

/** Who can open a space. */
export interface SpaceAccessOut {
  grants: Grant[];
  /** Your space-wide level; null when you see the space only through pages shared with you. */
  my_level: Level | null;
  can_manage: boolean;
  /** Changes whenever the grants change; send it back as `if_match` or If-Match. */
  etag: string;
  /** Only on a change, only when true: live edits accepted before it were not stored within 5 s. */
  stored_pending?: boolean;
}

/** `struct SpaceAccessIn`: a space's whole new access list (`deny_unknown_fields`). */
export const SpaceAccessIn = serde(
  z.strictObject({
    /** Replaces the whole list. */
    grants: z.array(GrantInSchema),
    /** Server admins: allow leaving yourself out. */
    force: z.boolean().nullish(),
    /** The `etag` you read; 409 `docs_access_stale` if the grants changed since (wins over If-Match). */
    if_match: z.string().nullish(),
  }),
  { name: "SpaceAccessIn" },
);
export type SpaceAccessIn = z.infer<typeof SpaceAccessIn>;

/** Where a page's access comes from. */
export interface Inherits {
  /** space | page */
  kind: string;
  /** The restricted page whose list applies; null for kind space or when that page is hidden from you. */
  page: PageRef | null;
  space: SpaceRef;
}

/** Who can open a page. */
export interface PageAccessOut {
  restricted: boolean;
  inherits_from: Inherits;
  /** The list in effect, its own or inherited. */
  grants: Grant[];
  /** They always have admin. */
  space_admins: Grant[];
  my_level: Level;
  can_manage: boolean;
  /** Changes whenever the grants, the restriction or the space admins change; send it back as `if_match`. */
  etag: string;
  /** Only on a change, only when true: live edits accepted before it were not stored within 5 s. */
  stored_pending?: boolean;
}

/** `struct PageAccessIn`: a page's new access (`deny_unknown_fields`). */
export const PageAccessIn = serde(
  z.strictObject({
    /** true: the page gets its own list (`grants`); false: it inherits again. */
    restricted: z.boolean(),
    grants: z.array(GrantInSchema).nullish(),
    /** Accepted for the space form's sake; on a page, space and server admins always keep admin. */
    force: z.boolean().nullish(),
    /** The `etag` you read; 409 `docs_access_stale` if access changed since (wins over If-Match). */
    if_match: z.string().nullish(),
  }),
  { name: "PageAccessIn" },
);
export type PageAccessIn = z.infer<typeof PageAccessIn>;

/** `409 docs_acl_lockout`: the change would take away the caller's own admin. */
export function lockout(): OmzError {
  return OmzError.domain(
    409,
    "docs_acl_lockout",
    "this change would remove your own admin access",
    "Keep an admin grant that covers you (GET /api/v1/docs/me lists your principals), or ask a space \
admin to make the change.",
  );
}

/** `409 docs_acl_no_admin`: a space's list needs an admin grant. */
export function noAdmin(): OmzError {
  return OmzError.domain(
    409,
    "docs_acl_no_admin",
    "a space needs at least one admin grant",
    "Keep at least one principal at level admin.",
  );
}

/** `409 docs_access_stale`: access changed since the caller read it. */
export function accessStale(): OmzError {
  return OmzError.domain(
    409,
    "docs_access_stale",
    "access changed since you read it",
    "Read the access again (GET …/access returns its etag), then retry with that etag as if_match.",
  );
}

function trimStartAll(text: string, prefix: string): string {
  let out = text;
  while (out.startsWith(prefix)) {
    out = out.slice(prefix.length);
  }
  return out;
}

function trimQuotes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === '"') start += 1;
  while (end > start && text[end - 1] === '"') end -= 1;
  return text.slice(start, end);
}

// A tag without its quotes and weak `W/`; `str::trim` (JS `trim`), as the body's `if_match` may carry any
// text.
function bare(tag: string): string {
  return trimQuotes(trimStartAll(tag.trim(), "W/"));
}

/** Refuses unless `if_match` (when sent) names `etag`; quotes and a weak `W/` are ignored. */
export function checkMatch(etag: string, ifMatchValue: string | null | undefined): void {
  if (ifMatchValue !== null && ifMatchValue !== undefined && bare(ifMatchValue) !== bare(etag)) {
    throw accessStale();
  }
}

/**
 * The first If-Match header (`HeaderMap::get`), when it is visible ASCII (`HeaderValue::to_str`).
 *
 * Fetch joins repeated lines with ", ", and Bun exposes only the joined value. The first line ends at the first
 * comma outside quotes, so repeated lines `"x"` and `"y"` yield `"x"`, as in Rust. A single line `"x", "y"`
 * also yields `"x"`, but Rust compares the whole line. Docs tags never contain commas, so only that list form differs.
 */
export function ifMatch(headers: Headers): string | null {
  const joined = headers.get("if-match");
  if (joined === null) {
    return null;
  }
  const value = firstLine(joined);
  if (!/^[\t\x20-\x7e]*$/.test(value)) {
    return null;
  }
  return value;
}

/** The first of the header lines Fetch joined with ", ": the text before the first comma outside quotes. */
export function firstLine(joined: string): string {
  let quoted = false;
  for (let i = 0; i < joined.length; i += 1) {
    const ch = joined[i];
    if (ch === '"') {
      quoted = !quoted;
    } else if (ch === "," && !quoted) {
      return joined.slice(0, i);
    }
  }
  return joined;
}

function bytes(id: string): Uint8Array {
  return Buffer.from(id.replaceAll("-", ""), "hex");
}

function utf8(text: string): Uint8Array {
  return Buffer.from(text, "utf8");
}

async function values(conn: Executor, sql: string, params: unknown[]): Promise<unknown[][]> {
  return (await conn.unsafe(sql, params as never[]).values()) as unknown as unknown[][];
}

async function fetchOne(conn: Executor, sql: string, params: unknown[]): Promise<unknown[]> {
  const row = (await values(conn, sql, params))[0];
  if (row === undefined) {
    throw OmzError.db(new RowNotFound());
  }
  return row;
}

/** `(cache_headers(etag), Json(out))`. */
function answer(c: Context<OmzEnv>, etag: string, out: unknown): Response {
  for (const [name, value] of acl.cacheHeaders(etag)) {
    c.header(name, value);
  }
  return json(c, out, 200);
}

/** `GET /api/v1/docs/spaces/{key}/access` (`docs.space_access_get`). */
export async function spaceAccessGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const key = pathString(c, "key");
  caller.read();
  const a = await acl.space(state, caller, key);
  a.require(Level.View);
  const out = await describeSpace(state, a);
  return answer(c, out.etag, out);
}

function spaceOut(grantList: Grant[], a: SpaceAccess, etag: string, storedPending: boolean): SpaceAccessOut {
  const out: SpaceAccessOut = {
    grants: grantList,
    my_level: a.level,
    can_manage: a.level === Level.Admin,
    etag,
  };
  if (storedPending) {
    out.stored_pending = true;
  }
  return out;
}

async function describeSpace(state: AppState, a: SpaceAccess, storedPending = false): Promise<SpaceAccessOut> {
  const conn = state.db().sql;
  const grantList = await grants.list(conn, state, a.acl_id);
  const etag = await spaceEtag(conn, a.space_id);
  return spaceOut(grantList, a, etag, storedPending);
}

/** The space list's etag: its id and its grants. */
export async function spaceEtag(conn: Executor, space: string): Promise<string> {
  const [aclId, list] = (await fetchOne(
    conn,
    "SELECT s.acl_id, coalesce((SELECT string_agg(g.principal || '=' || g.level, ',' ORDER BY g.principal) \
FROM omz.docs_acl_grants g WHERE g.acl_id = s.acl_id), '') \
FROM omz.docs_spaces s WHERE s.id = $1",
    [space],
  )) as [string, string];
  return acl.etag([bytes(aclId), utf8(list)]);
}

/** `PUT /api/v1/docs/spaces/{key}/access` (`docs.space_access_update`). */
export async function spaceAccessUpdate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const key = pathString(c, "key");
  const headers = c.req.raw.headers;
  const body = await readJson(c, SpaceAccessIn);
  caller.write();
  body.if_match = body.if_match ?? ifMatch(headers);
  // A client that disconnects drops the handler in Rust: the signal ends its row lock waits.
  const out = await setSpaceAccess(state, caller, key, body, c.req.raw.signal);
  return answer(c, out.etag, out);
}

/**
 * The change behind `PUT /spaces/{key}/access`. It reaches every page of the space: unrestricted pages inherit
 * the list, and space admins administer every page.
 */
export async function setSpaceAccess(
  state: AppState,
  caller: Caller,
  key: string,
  body: SpaceAccessIn,
  signal?: AbortSignal,
): Promise<SpaceAccessOut> {
  const fresh = grants.normalizeAll(body.grants);
  let written: SpaceWritten;
  try {
    written = await writeSpace(state, caller, key, fresh, body, signal);
  } catch (error) {
    throw busy(error);
  }
  if (written.home !== null) {
    await tell(state, caller, written.home, written.before, fresh);
  }
  const done = written.access;
  publish(state, { type: "space", space_id: done.space_id, space_key: done.key, op: "access" });
  treeEvent(state, done.space_id, done.key, null, written.tree_rev);
  const pages = (
    (await state.db().sql.unsafe("SELECT id FROM omz.docs_pages WHERE space_id = $1", [done.space_id])) as unknown as {
      id: string;
    }[]
  ).map((row) => row.id);
  const storedPending = await live.accessChanged(state, pages, signal);
  const a = await acl.space(state, caller, key);
  return describeSpace(state, a, storedPending);
}

interface SpaceWritten {
  access: SpaceAccess;
  before: Grants;
  home: string | null;
  tree_rev: number;
}

async function writeSpace(
  state: AppState,
  caller: Caller,
  key: string,
  fresh: Grants,
  body: SpaceAccessIn,
  signal?: AbortSignal,
): Promise<SpaceWritten> {
  return beginSpace(state, caller, key, null, async (tx, a) => {
    adminOf(a);
    checkSpace(caller, fresh, body.force ?? null);
    const [home] = (await fetchOne(
      tx,
      "SELECT home_page_id FROM omz.docs_spaces WHERE id = $1 FOR NO KEY UPDATE",
      [a.space_id],
    )) as [string | null];
    checkMatch(await spaceEtag(tx, a.space_id), body.if_match ?? null);
    await grants.checkPrivate(tx, a.space_id, fresh);
    await grants.checkNew(tx, state, a.acl_id, fresh);
    await acl.holdForChange(tx, a.acl_id);
    const before = await grantsOf(tx, a.acl_id);
    await grants.replace(tx, a.acl_id, fresh, caller.personId());
    const [treeRev] = (await fetchOne(
      tx,
      "UPDATE omz.docs_spaces SET tree_rev = tree_rev + 1 WHERE id = $1 RETURNING tree_rev",
      [a.space_id],
    )) as [number];
    await audit(tx, caller, "docs.space_access_changed", `space:${a.space_id}`, { grants: fresh.length });
    return { access: a, before, home, tree_rev: Number(treeRev) };
  }, signal);
}

/** One admin grant must remain, and it must cover the caller (server admins may pass `force`). */
function checkSpace(caller: Caller, fresh: Grants, force: boolean | null): void {
  if (!fresh.some(([, level]) => level === Level.Admin)) {
    throw noAdmin();
  }
  const forced = caller.superAdmin() && force === true;
  if (!coversAdmin(caller, fresh) && !forced) {
    throw lockout();
  }
}

function coversAdmin(caller: Caller, list: Grants): boolean {
  const keys = caller.keys();
  return list.some(([principal, level]) => level === Level.Admin && keys.includes(principal));
}

async function grantsOf(conn: Executor, aclId: string): Promise<Grants> {
  const rows = (await conn.unsafe("SELECT principal, level FROM omz.docs_acl_grants WHERE acl_id = $1", [
    aclId,
  ])) as unknown as { principal: string; level: number }[];
  const out: Grants = [];
  for (const row of rows) {
    const level = Level.fromRank(row.level);
    if (level !== null) {
      out.push([row.principal, level]);
    }
  }
  return out;
}

// After the commit; a notification that fails is logged, the access change stands.
async function tell(state: AppState, caller: Caller, page: string, before: Grants, after: Grants): Promise<void> {
  try {
    await share.shared(state, caller, page, before, after);
  } catch (error) {
    log.warn("share notifications failed", { page, error: String(OmzError.from(error).message) });
  }
}

function treeEvent(state: AppState, space: string, key: string, page: string | null, treeRev: number): void {
  publish(state, { type: "tree", space_id: space, space_key: key, page_id: page, op: "access", tree_rev: treeRev });
}

/** `GET /api/v1/docs/pages/{id}/access` (`docs.page_access_get`). */
export async function pageAccessGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.read();
  const a = await acl.page(state, caller, id);
  const out = await describePage(state, caller, a);
  return answer(c, out.etag, out);
}

async function describePage(
  state: AppState,
  caller: Caller,
  a: PageAccess,
  storedPending = false,
): Promise<PageAccessOut> {
  const conn = state.db().sql;
  const [id, key, name, icon, spaceAcl] = (await fetchOne(
    conn,
    "SELECT id, key, name, icon, acl_id FROM omz.docs_spaces WHERE id = $1",
    [a.space_id],
  )) as [string, string, string, string | null, string];
  const space: SpaceRef = { id, key, name, icon };
  const spaceAdmins = (await grants.list(conn, state, spaceAcl)).filter((g) => g.level === Level.Admin);
  const grantList = await grants.list(conn, state, a.acl_id);
  const etag = (await pageState(conn, a.page_id)).etag;
  const out: PageAccessOut = {
    restricted: a.own_acl,
    inherits_from: await inherits(state, caller, a, space),
    grants: grantList,
    space_admins: spaceAdmins,
    my_level: a.level,
    can_manage: a.level === Level.Admin,
    etag,
  };
  if (storedPending) {
    out.stored_pending = true;
  }
  return out;
}

async function inherits(state: AppState, caller: Caller, a: PageAccess, space: SpaceRef): Promise<Inherits> {
  const owner = (
    (await state.db().sql.unsafe(
      "SELECT id FROM omz.docs_pages WHERE acl_id = $1 AND own_acl AND space_id = $2 LIMIT 1",
      [a.acl_id, a.space_id],
    )) as unknown as { id: string }[]
  )[0]?.id;
  if (owner === undefined) {
    return { kind: "space", page: null, space };
  }
  const p = (await pageReads.summaries(state, caller, [owner], false)).pop();
  return {
    kind: "page",
    page: p === undefined ? null : { id: p.id, title: p.title, icon: p.icon, space_key: p.space_key },
    space,
  };
}

/** The access state a page change starts from, with its etag. */
export interface PageState {
  acl_id: string;
  own_acl: boolean;
  parent_id: string | null;
  /** The list of the page's space; a restriction never writes it. */
  space_acl: string;
  etag: string;
}

/** Reads [`PageState`]. Every access writer holds the space's tree lock, so a writer reads it unlocked. */
export async function pageState(conn: Executor, page: string): Promise<PageState> {
  const [aclId, ownAcl, parentId, spaceAcl, list, admins] = (await fetchOne(
    conn,
    "SELECT p.acl_id, p.own_acl, p.parent_id, s.acl_id, \
coalesce((SELECT string_agg(g.principal || '=' || g.level, ',' ORDER BY g.principal) \
FROM omz.docs_acl_grants g WHERE g.acl_id = p.acl_id), ''), \
coalesce((SELECT string_agg(g.principal, ',' ORDER BY g.principal) \
FROM omz.docs_acl_grants g WHERE g.acl_id = s.acl_id AND g.level = 4), '') \
FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id WHERE p.id = $1",
    [page],
  )) as [string, boolean, string | null, string, string, string];
  const etag = acl.etag([bytes(aclId), Uint8Array.of(ownAcl ? 1 : 0), utf8(list), utf8(admins)]);
  return { acl_id: aclId, own_acl: ownAcl, parent_id: parentId, space_acl: spaceAcl, etag };
}

/** `PUT /api/v1/docs/pages/{id}/access` (`docs.page_access_update`). */
export async function pageAccessUpdate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const headers = c.req.raw.headers;
  const body = await readJson(c, PageAccessIn);
  caller.write();
  body.if_match = body.if_match ?? ifMatch(headers);
  // A client that disconnects drops the handler in Rust: the signal ends its row lock waits.
  const out = await setPageAccess(state, caller, id, body, c.req.raw.signal);
  return answer(c, out.etag, out);
}

/**
 * One page access change: restrict to `grants` (non-null) or inherit again (null), only if access still matches
 * `if_match`.
 */
export interface Change {
  grants: Grants | null;
  if_match: string | null;
}

/** The change behind `PUT /pages/{id}/access`. */
export async function setPageAccess(
  state: AppState,
  caller: Caller,
  id: string,
  body: PageAccessIn,
  signal?: AbortSignal,
): Promise<PageAccessOut> {
  const fresh = grants.normalizeAll(body.grants ?? []);
  const change: Change = { grants: body.restricted ? fresh : null, if_match: body.if_match ?? null };
  let written: PageWritten;
  try {
    written = await writePage(state, caller, id, change, signal);
  } catch (error) {
    throw busy(error);
  }
  if (change.grants !== null) {
    await tell(state, caller, id, written.before, change.grants);
  }
  const done = written.access;
  const [treeRev] = (await fetchOne(state.db().sql, "SELECT tree_rev FROM omz.docs_spaces WHERE id = $1", [
    done.space_id,
  ])) as [number];
  treeEvent(state, done.space_id, done.space_key, id, Number(treeRev));
  publish(state, { type: "page", page_id: id, space_id: done.space_id, op: "access", content_rev: null });
  const storedPending = await live.accessChanged(state, written.touched, signal);
  const a = await acl.page(state, caller, id);
  return describePage(state, caller, a, storedPending);
}

interface PageWritten {
  access: PageAccess;
  before: Grants;
  touched: string[];
}

async function writePage(
  state: AppState,
  caller: Caller,
  id: string,
  change: Change,
  signal?: AbortSignal,
): Promise<PageWritten> {
  return beginPage(state, caller, id, null, async (tx, found) => {
    const a = acl.untrashed(found);
    a.require(Level.Admin);
    const now = await pageState(tx, id);
    checkMatch(now.etag, change.if_match);
    const before = await grantsOf(tx, now.acl_id);
    const touched =
      change.grants !== null
        ? await restrict(tx, state, caller, a, now, change.grants)
        : await unrestrict(tx, caller, a, now);
    await audit(tx, caller, "docs.page_access_changed", `page:${id}`, {
      restricted: change.grants !== null,
      grants: change.grants === null ? 0 : change.grants.length,
      pages: touched.length,
    });
    return { access: a, before, touched };
  }, signal);
}

// The caller stays admin: through `grants`, as a space admin or as a server admin.
function keepsAdmin(caller: Caller, a: PageAccess, list: Grants): boolean {
  return a.sees_all || coversAdmin(caller, list);
}

async function restrict(
  tx: Tx,
  state: AppState,
  caller: Caller,
  a: PageAccess,
  now: PageState,
  g: Grants,
): Promise<string[]> {
  if (!keepsAdmin(caller, a, g)) {
    throw lockout();
  }
  await grants.checkPrivate(tx, a.space_id, g);
  await grants.checkNew(tx, state, now.acl_id, g);
  const by = caller.personId();
  if (now.own_acl && now.acl_id !== now.space_acl) {
    await acl.holdForChange(tx, now.acl_id);
    await grants.replace(tx, now.acl_id, g, by);
    const rows = (await tx.unsafe("SELECT id FROM omz.docs_pages WHERE acl_id = $1", [now.acl_id])) as unknown as {
      id: string;
    }[];
    return rows.map((row) => row.id);
  }
  const fresh = await grants.newAcl(tx, g, by);
  const touched = await inherit(tx, a.page_id, fresh);
  await tx.unsafe("UPDATE omz.docs_pages SET own_acl = true WHERE id = $1", [a.page_id]);
  return touched;
}

// Inherits again from the parent (or the space); refused when the caller would not be admin there.
async function unrestrict(tx: Tx, caller: Caller, a: PageAccess, now: PageState): Promise<string[]> {
  if (!now.own_acl) {
    return [];
  }
  const [to, level] = (await fetchOne(
    tx,
    "SELECT x.acl, coalesce((SELECT l.level FROM omz.docs_acl_levels($3) l WHERE l.acl_id = x.acl), 0)::int2 \
FROM (SELECT coalesce((SELECT p.acl_id FROM omz.docs_pages p WHERE p.id = $1), s.acl_id) AS acl \
FROM omz.docs_spaces s WHERE s.id = $2) x",
    [now.parent_id, a.space_id, caller.keys()],
  )) as [string, number];
  if (!a.sees_all && level < Level.rank(Level.Admin)) {
    throw lockout();
  }
  await tx.unsafe("UPDATE omz.docs_pages SET own_acl = false WHERE id = $1", [a.page_id]);
  const touched = await inherit(tx, a.page_id, to);
  await acl.holdForChange(tx, now.acl_id);
  await tx.unsafe("DELETE FROM omz.docs_acls WHERE id = $1 AND id <> $2", [now.acl_id, now.space_acl]);
  return touched;
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/spaces/:key/access", (c) => spaceAccessGet(c, state));
  app.put("/api/v1/docs/spaces/:key/access", (c) => spaceAccessUpdate(c, state));
  app.get("/api/v1/docs/pages/:id/access", (c) => pageAccessGet(c, state));
  app.put("/api/v1/docs/pages/:id/access", (c) => pageAccessUpdate(c, state));
  return app;
}
