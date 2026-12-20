/**
 * A caller's level on one page or space, from the access lists and the `docmodel` access rules.
 * Also the `ETag` helpers.
 * A page the caller cannot view answers 404 like a missing one.
 * So does anything in another person's personal space or a hidden space.
 */
import { createHash } from "node:crypto";

import { type AppState, type Executor, query } from "../../../core/index.ts";
import { access as rules } from "../../../lib/docmodel/index.ts";

import type { Caller } from "../caller.ts";
import { Level } from "../level.ts";
import { archived, levelRequired, pageNotFound, spaceNotFound } from "../error.ts";
import { audit, begin, type Tx } from "./index.ts";

/** The fields of a [`PageAccess`]. */
export interface PageAccessFields {
  page_id: string;
  space_id: string;
  space_key: string;
  parent_id: string | null;
  acl_id: string;
  own_acl: boolean;
  trashed: boolean;
  archived: boolean;
  level: Level;
  /** The level came only from the server admin override. */
  break_glass: boolean;
  /** A space admin or server admin: sees and administers every page of the space. */
  sees_all: boolean;
}

/** A page and the caller's effective level on it. */
export class PageAccess implements PageAccessFields {
  page_id: string;
  space_id: string;
  space_key: string;
  parent_id: string | null;
  acl_id: string;
  own_acl: boolean;
  trashed: boolean;
  archived: boolean;
  level: Level;
  break_glass: boolean;
  sees_all: boolean;

  constructor(fields: PageAccessFields) {
    this.page_id = fields.page_id;
    this.space_id = fields.space_id;
    this.space_key = fields.space_key;
    this.parent_id = fields.parent_id;
    this.acl_id = fields.acl_id;
    this.own_acl = fields.own_acl;
    this.trashed = fields.trashed;
    this.archived = fields.archived;
    this.level = fields.level;
    this.break_glass = fields.break_glass;
    this.sees_all = fields.sees_all;
  }

  /** 403 `docs_level_required` unless the level reaches `needed`; in an archived space only admins change things. */
  require(needed: Level): this {
    requireLevel(this.level, needed);
    if (this.archived) inArchive(this.level, needed);
    return this;
  }
}

/** The fields of a [`SpaceAccess`]. */
export interface SpaceAccessFields {
  space_id: string;
  key: string;
  acl_id: string;
  kind: string;
  archived: boolean;
  level: Level | null;
  /** A space admin or server admin: sees every page of the space. */
  sees_all: boolean;
}

/** A space and the caller's space-wide level (`null`: it sees only some of its pages). */
export class SpaceAccess implements SpaceAccessFields {
  space_id: string;
  key: string;
  acl_id: string;
  kind: string;
  archived: boolean;
  level: Level | null;
  sees_all: boolean;

  constructor(fields: SpaceAccessFields) {
    this.space_id = fields.space_id;
    this.key = fields.key;
    this.acl_id = fields.acl_id;
    this.kind = fields.kind;
    this.archived = fields.archived;
    this.level = fields.level;
    this.sees_all = fields.sees_all;
  }

  /** [`PageAccess.require`] on the space's own access list. */
  require(needed: Level): this {
    const level = this.level;
    if (level === null) throw levelRequired(needed);
    requireLevel(level, needed);
    if (this.archived) inArchive(level, needed);
    return this;
  }
}

function requireLevel(level: Level, needed: Level): void {
  if (Level.lt(level, needed)) throw levelRequired(needed);
}

// In an archived space only admins change anything.
function inArchive(level: Level, needed: Level): void {
  if (Level.lt(Level.View, needed) && Level.lt(level, Level.Admin)) throw archived();
}

/**
 * The effective level from what the caller's keys reach in the governing list and in the space list.
 * The flag is set when only the server admin override gave it.
 */
export function effective(caller: Caller, aclLevel: number, spaceLevel: number): [Level | null, boolean] {
  const clamped = Math.min(Math.max(aclLevel, 0), rules.ADMIN);
  const plainBy: rules.Override = spaceLevel === rules.ADMIN ? rules.Override.SpaceAdmin : rules.Override.None;
  const by: rules.Override = caller.superAdmin() ? rules.Override.SuperAdmin : plainBy;
  const plain = rules.effective(clamped, plainBy);
  const level = rules.effective(clamped, by);
  return [Level.fromRank(level), plain === rules.NONE && level !== rules.NONE];
}

interface PageRow {
  id: string;
  space_id: string;
  space_key: string;
  parent_id: string | null;
  acl_id: string;
  own_acl: boolean;
  trashed: boolean;
  archived: boolean;
  acl_level: number;
  space_level: number;
}

/**
 * Runs one query. An abort cancels the PostgreSQL statement and rejects immediately with the abort reason.
 * `query.cancel()` sends a CancelRequest after the statement starts.
 */
async function rowsOf<T>(conn: Executor, sql: string, params: unknown[], signal?: AbortSignal): Promise<T[]> {
  if (signal === undefined) return (await query(() => conn.unsafe(sql, params as never))) as unknown as T[];
  signal.throwIfAborted();
  const pending = conn.unsafe(sql, params as never);
  const stop = Promise.withResolvers<never>();
  const onAbort = (): void => {
    void Promise.resolve(pending.cancel() as unknown).catch(() => {});
    stop.reject(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const aborted = stop.promise;
  try {
    // The race also takes the cancelled query's late rejection, so it never goes unhandled.
    return (await Promise.race([query(() => pending), aborted])) as unknown as T[];
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function pageRow(conn: Executor, caller: Caller, id: string, signal?: AbortSignal): Promise<PageRow | null> {
  const rows = await rowsOf<PageRow>(
    conn,
    "SELECT p.id, p.space_id, s.key AS space_key, p.parent_id, p.acl_id, p.own_acl, " +
      "p.deleted_at IS NOT NULL AS trashed, s.archived_at IS NOT NULL AS archived, " +
      "coalesce((SELECT l.level FROM omz.docs_acl_levels($2) l WHERE l.acl_id = p.acl_id), 0)::int2 " +
      "AS acl_level, " +
      "coalesce((SELECT l.level FROM omz.docs_acl_levels($2) l WHERE l.acl_id = s.acl_id), 0)::int2 " +
      "AS space_level " +
      "FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
      "WHERE p.id = $1 AND s.deleted_at IS NULL AND (s.shared OR s.owner_id = $3)",
    [id, caller.keys(), caller.personId()],
    signal,
  );
  return rows[0] ?? null;
}

function pageAccess(caller: Caller, row: PageRow | null): PageAccess {
  if (row === null) throw pageNotFound();
  const [level, breakGlass] = effective(caller, row.acl_level, row.space_level);
  if (level === null) throw pageNotFound();
  return new PageAccess({
    page_id: row.id,
    space_id: row.space_id,
    space_key: row.space_key,
    parent_id: row.parent_id,
    acl_id: row.acl_id,
    own_acl: row.own_acl,
    trashed: row.trashed,
    archived: row.archived,
    level,
    break_glass: breakGlass,
    sees_all: caller.superAdmin() || row.space_level === rules.ADMIN,
  });
}

/**
 * The caller's access to an untrashed page. Hidden, trashed, and unknown pages all answer 404.
 * An abort cancels the query and rejects the call with its reason.
 */
export async function page(state: AppState, caller: Caller, id: string, signal?: AbortSignal): Promise<PageAccess> {
  return untrashed(await pageAny(state, caller, id, signal));
}

/** [`page`], trashed pages included (restore, delete forever, the trash list). */
export async function pageAny(
  state: AppState,
  caller: Caller,
  id: string,
  signal?: AbortSignal,
): Promise<PageAccess> {
  return pageAccess(caller, await pageRow(state.db().sql, caller, id, signal));
}

/** [`page`] read on `conn` (a [`snapshot`]): a plain read, nothing locked. */
export async function pageOn(conn: Executor, caller: Caller, id: string, signal?: AbortSignal): Promise<PageAccess> {
  return untrashed(pageAccess(caller, await pageRow(conn, caller, id, signal)));
}

/**
 * [`pageAny`] decided inside `tx`: the page row and then its access lists are held FOR SHARE, so the level holds
 * until commit (an access change waits for this transaction).
 */
export async function pageAnyIn(tx: Tx, caller: Caller, id: string): Promise<PageAccess> {
  return heldPage(tx, caller, id, "Share");
}

/** [`page`] decided inside `tx` (see [`pageAnyIn`]). */
export async function pageIn(tx: Tx, caller: Caller, id: string): Promise<PageAccess> {
  return untrashed(await pageAnyIn(tx, caller, id));
}

/**
 * [`pageIn`] for a writer that then updates the page row.
 * The row is held FOR NO KEY UPDATE and its access lists FOR SHARE.
 * Two FOR SHARE holders upgrading the same row would deadlock.
 */
export async function pageForUpdateIn(tx: Tx, caller: Caller, id: string): Promise<PageAccess> {
  return untrashed(await heldPage(tx, caller, id, "Update"));
}

type Hold = "Share" | "Update";

async function heldPage(tx: Tx, caller: Caller, id: string, how: Hold): Promise<PageAccess> {
  const sql =
    how === "Share"
      ? "SELECT p.acl_id, s.acl_id FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
        "WHERE p.id = $1 FOR SHARE OF p"
      : "SELECT p.acl_id, s.acl_id FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
        "WHERE p.id = $1 FOR NO KEY UPDATE OF p";
  // Both columns are named `acl_id`: read them by position.
  const rows = (await query(() => tx.unsafe(sql, [id]).values())) as unknown as [string, string][];
  const held = rows[0];
  if (held === undefined) throw pageNotFound();
  const [pageAcl, spaceAcl] = held;
  await holdAcls(tx, [pageAcl, spaceAcl]);
  return pageAccess(caller, await pageRow(tx, caller, id));
}

/**
 * Holds access lists FOR SHARE, in ascending id order. Lock order: tree locks, then page rows, then space rows,
 * then access lists; audit rows come last.
 */
export async function holdAcls(tx: Tx, acls: readonly string[]): Promise<void> {
  const ids = [...new Set(acls)].toSorted();
  await rowsOf(tx, "SELECT id FROM omz.docs_acls WHERE id = ANY($1) ORDER BY id FOR SHARE", [ids]);
}

/**
 * An access change holds the list it rewrites FOR UPDATE.
 * It waits for every writer holding it FOR SHARE, and every later writer decides on the new grants.
 */
export async function holdForChange(tx: Tx, acl: string): Promise<void> {
  await rowsOf(tx, "SELECT id FROM omz.docs_acls WHERE id = $1 FOR UPDATE", [acl]);
}

/** A trashed page answers like a missing one. */
export function untrashed(access: PageAccess): PageAccess {
  if (access.trashed) throw pageNotFound();
  return access;
}

/** A server admin's read of a page no grant of theirs reaches: one `docs.break_glass` audit row per read. */
export async function auditBreakGlass(state: AppState, caller: Caller, access: PageAccess): Promise<void> {
  if (!access.break_glass) return;
  await begin(state, async (tx) => {
    await audit(tx, caller, "docs.break_glass", `page:${access.page_id}`, { space_id: access.space_id });
  });
}

interface SpaceRow {
  id: string;
  key: string;
  acl_id: string;
  kind: string;
  archived: boolean;
  space_level: number;
  any_page: boolean;
}

/** The caller's access to a space: a space-wide grant, or at least one page it can view; else 404. */
export async function space(state: AppState, caller: Caller, key: string): Promise<SpaceAccess> {
  const row = await spaceRow(state.db().sql, caller, key);
  if (row === null) throw spaceNotFound();
  const found = spaceAccess(caller, row);
  if (found === null) throw spaceNotFound();
  return found;
}

/** [`space`] decided inside `tx`: the space's access list is held FOR SHARE before the read. */
export async function spaceIn(tx: Tx, caller: Caller, key: string): Promise<SpaceAccess> {
  const acls = await rowsOf<{ acl_id: string }>(
    tx,
    "SELECT acl_id FROM omz.docs_spaces WHERE key = omz.docs_space_key($1) AND deleted_at IS NULL",
    [key],
  );
  const acl = acls[0];
  if (acl === undefined) throw spaceNotFound();
  await holdAcls(tx, [acl.acl_id]);
  const row = await spaceRow(tx, caller, key);
  if (row === null) throw spaceNotFound();
  const found = spaceAccess(caller, row);
  if (found === null) throw spaceNotFound();
  return found;
}

async function spaceRow(conn: Executor, caller: Caller, key: string): Promise<SpaceRow | null> {
  const rows = await rowsOf<SpaceRow>(
    conn,
    "SELECT s.id, s.key, s.acl_id, s.kind, s.archived_at IS NOT NULL AS archived, " +
      "coalesce((SELECT l.level FROM omz.docs_acl_levels($2) l WHERE l.acl_id = s.acl_id), 0)::int2 " +
      "AS space_level, " +
      "EXISTS (SELECT 1 FROM omz.docs_pages p JOIN omz.docs_acl_levels($2) l ON l.acl_id = p.acl_id " +
      "WHERE p.space_id = s.id AND p.deleted_at IS NULL) AS any_page " +
      "FROM omz.docs_spaces s WHERE s.key = omz.docs_space_key($1) AND s.deleted_at IS NULL " +
      "AND (s.shared OR s.owner_id = $3)",
    [key, caller.keys(), caller.personId()],
  );
  return rows[0] ?? null;
}

function spaceAccess(caller: Caller, row: SpaceRow): SpaceAccess | null {
  const [level] = effective(caller, row.space_level, row.space_level);
  if (level === null && !row.any_page) return null;
  return new SpaceAccess({
    space_id: row.id,
    key: row.key,
    acl_id: row.acl_id,
    kind: row.kind,
    archived: row.archived,
    level,
    sees_all: caller.superAdmin() || row.space_level === rules.ADMIN,
  });
}

const encoder = new TextEncoder();

/**
 * A strong `ETag` over `parts`: the hex of the first 16 bytes of their length-prefixed SHA-256.
 * A string part is hashed as its UTF-8 bytes (`str::as_bytes`).
 */
export function etag(parts: readonly (Uint8Array | string)[]): string {
  const hasher = createHash("sha256");
  for (const raw of parts) {
    const part = typeof raw === "string" ? encoder.encode(raw) : raw;
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(part.byteLength));
    hasher.update(len);
    hasher.update(part);
  }
  const head = hasher.digest().subarray(0, 16);
  return `"${head.toString("hex")}"`;
}

/** The caller's principal keys as `ETag` input, so a change of principals changes every tag. */
export function keysTag(caller: Caller): Uint8Array {
  const keys = encoder.encode(caller.keys().join("\n"));
  const out = new Uint8Array(keys.byteLength + 1);
  out.set(keys);
  out[keys.byteLength] = caller.superAdmin() ? 1 : 0;
  return out;
}

// `HeaderValue::to_str`: visible ASCII and tab only.
function visibleAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!((code >= 32 && code < 127) || code === 9)) return false;
  }
  return true;
}

/**
 * `If-None-Match` names `tag` (weak or strong) or is `*`.
 * `headers` is the request's headers (`c.req.raw.headers`), or the header's value itself.
 *
 * Rust reads the first `If-None-Match` header and checks its comma-separated tags.
 * Fetch joins repeated lines with ", ", and Bun exposes only the joined value.
 * A single-line list keeps the same result. With repeated lines, a later match can produce 304 here.
 * Rust sees only the first line and returns 200. Docs tags contain no commas.
 */
export function notModified(headers: Headers | string | null | undefined, tag: string): boolean {
  const value = typeof headers === "string" || headers === null || headers === undefined
    ? headers
    : headers.get("if-none-match");
  if (value === null || value === undefined || !visibleAscii(value)) return false;
  return value
    .split(",")
    .map((candidate) => candidate.trim())
    .some((candidate) => candidate === "*" || trimWeak(candidate) === tag);
}

// `trim_start_matches("W/")`: every leading `W/`.
function trimWeak(candidate: string): string {
  let out = candidate;
  while (out.startsWith("W/")) out = out.slice(2);
  return out;
}

// `HeaderValue::from_str`: every UTF-8 byte at least 32 and not 127, or a tab.
function validHeaderValue(value: string): boolean {
  for (const byte of encoder.encode(value)) {
    if (!((byte >= 32 && byte !== 127) || byte === 9)) return false;
  }
  return true;
}

/** `ETag` and `Cache-Control: private, no-cache`, as (name, value) pairs. */
export function cacheHeaders(tag: string): [string, string][] {
  return [
    ["etag", validHeaderValue(tag) ? tag : '"0"'],
    ["cache-control", "private, no-cache"],
  ];
}
