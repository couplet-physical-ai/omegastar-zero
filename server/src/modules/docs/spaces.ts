/**
 * Docs spaces: list, create, get, settings, archive, soft delete and restore.
 * The list holds spaces you can see at space level or through a page.
 * A new space gets its access list and an Overview home page.
 */
import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  type AppState,
  bool,
  ListQuery,
  listQuery,
  MAX_UUID,
  newId,
  OmzError,
  type OmzEnv,
  one,
  Page,
  queryParams,
  readJson,
  serde,
  uuidVersion,
  json,
  jsonText,
} from "../../core/index.ts";
import { keys as keyRules } from "../../lib/docmodel/index.ts";
import { Caller, Level } from "./caller.ts";
import * as acl from "./db/acl.ts";
import type { SpaceAccess } from "./db/acl.ts";
import * as grants from "./db/grants.ts";
import { audit, begin, type Tx } from "./db/index.ts";
import { serdeUuid } from "./db/schemas.ts";
import { idTaken, levelRequired, spaceNotFound } from "./error.ts";
import * as events from "./events.ts";
import { pathString } from "./http.ts";
import { beginSpace, busy, lockSpaces } from "./moves/lock.ts";
import { lockout } from "./moves.ts";
import * as pageReads from "./page_reads.ts";
import { type PageSummary, type PersonRef, personRefOf } from "./page_reads.ts";
import * as pages from "./pages.ts";
import * as personal from "./personal.ts";

/** A space as the caller sees it. */
export interface Space {
  id: string;
  key: string;
  name: string;
  description: string;
  icon: string | null;
  /** team | personal | archive */
  kind: string;
  home_page_id: string | null;
  owner: PersonRef | null;
  created_by: PersonRef | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  /** Your space-wide level; null when you see the space only through pages shared with you. */
  my_level: Level | null;
  /** True when you see only some of its pages. */
  partial: boolean;
  page_count: number;
  starred: boolean;
  watching: boolean;
  /** Absent when none. */
  home_page?: PageSummary;
}

/** A new space. */
export interface NewSpace {
  /** A client-minted `UUIDv7` (optional). */
  id: string | null;
  /** Team spaces: 2-16 characters, ^[A-Z][A-Z0-9]{1,15}$ (ignored for kind personal). */
  key: string | null;
  name: string;
  description: string;
  icon: string | null;
  /** team (default) | personal (answers your personal space) */
  kind: string | null;
  /** The initial access list; default everyone view, you admin, your department edit. */
  grants: grants.GrantIn[] | null;
}

/** Space settings to change; absent fields stay. */
export interface SpacePatch {
  name: string | null;
  description: string | null;
  /** An empty string clears it. */
  icon: string | null;
  home_page_id: string | null;
  archived: boolean | null;
}

export interface SpaceFilter {
  /** Matches the name anywhere or the key as a prefix. */
  q: string | null;
  /** team | personal | archive */
  kind: string | null;
  starred: boolean | null;
  include_archived: boolean | null;
}

/** One page of spaces. */
export interface SpacePage {
  items: Space[];
  next_cursor: string | null;
}

export interface Confirm {
  /** Must equal the space key. */
  confirm: string | null;
}

/** A deleted space. */
export interface Deleted {
  id: string;
  deleted_at: string;
}

// Shared request helpers (serde shapes of uuids, query strings and cursors).

/** A cursor key that is a serde `Uuid` (`cursor_key::<Uuid>()`), lower-case hyphenated out. */
export const uuidKey = serdeUuid();

interface SpaceRow {
  id: string;
  key: string;
  name: string;
  description: string;
  icon: string | null;
  kind: string;
  home_page_id: string | null;
  owner: unknown;
  created_by: unknown;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  space_level: number;
  page_count: number;
  starred: boolean;
  watching: boolean;
}

const COLUMNS =
  "s.id, s.key, s.name, s.description, s.icon, s.kind, " +
  "(SELECT h.id FROM omz.docs_pages h LEFT JOIN omz.docs_acl_levels($1) hm ON hm.acl_id = h.acl_id " +
  "WHERE h.id = s.home_page_id AND h.deleted_at IS NULL AND ($2 OR sl.level = 4 OR hm.level IS NOT NULL)) " +
  "AS home_page_id, " +
  "omz.docs_person_json(s.owner_id) AS owner, omz.docs_person_json(s.created_by) AS created_by, " +
  "s.created_at, s.updated_at, s.archived_at, coalesce(sl.level, 0)::int2 AS space_level, " +
  "(SELECT count(*) FROM omz.docs_pages p LEFT JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id " +
  "WHERE p.space_id = s.id AND p.deleted_at IS NULL AND ($2 OR sl.level = 4 OR m.level IS NOT NULL)) AS page_count, " +
  "EXISTS (SELECT 1 FROM omz.docs_stars x WHERE x.person_id = $3 AND x.target_kind = 'space' " +
  "AND x.target_id = s.id) AS starred, " +
  "EXISTS (SELECT 1 FROM omz.docs_watchers x WHERE x.person_id = $3 AND x.target_kind = 'space' " +
  "AND x.target_id = s.id) AS watching " +
  "FROM omz.docs_spaces s LEFT JOIN omz.docs_acl_levels($1) sl ON sl.acl_id = s.acl_id";

function space(c: Caller, r: SpaceRow): Space {
  const [myLevel] = acl.effective(c, r.space_level, r.space_level);
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    icon: r.icon,
    kind: r.kind,
    home_page_id: r.home_page_id,
    owner: personRefOf(r.owner),
    created_by: personRefOf(r.created_by),
    created_at: r.created_at,
    updated_at: r.updated_at,
    archived_at: r.archived_at,
    my_level: myLevel,
    partial: myLevel === null,
    page_count: Number(r.page_count),
    starred: r.starred,
    watching: r.watching,
  };
}

/** `Query<SpaceFilter>`: unknown keys ignored, absent fields null. */
export const SpaceFilter = serde(
  z.object({
    q: z.string().nullish(),
    kind: z.string().nullish(),
    starred: bool().nullish(),
    include_archived: bool().nullish(),
  }),
  { name: "SpaceFilter" },
).transform(
    (f): SpaceFilter => ({
      q: f.q ?? null,
      kind: f.kind ?? null,
      starred: f.starred ?? null,
      include_archived: f.include_archived ?? null,
    }),
  );

/** `Query<Confirm>`. */
export const Confirm = serde(z.object({ confirm: z.string().nullish() }), { name: "Confirm" }).transform((q): Confirm => ({ confirm: q.confirm ?? null }));

/** `docs.spaces_list`: the spaces you can see. */
export async function spacesList(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const q = listQuery(c);
  const f = queryParams(c, SpaceFilter);
  caller.read();
  const page = await list(state, caller, q, f);
  const body: SpacePage = { items: page.items, next_cursor: page.next_cursor };
  return json(c, body);
}

/** The spaces the caller can see, newest first, keyset on id. */
export async function list(state: AppState, c: Caller, q: ListQuery, f: SpaceFilter): Promise<Page<Space>> {
  const before = q.cursorKey<string>(uuidKey) ?? MAX_UUID;
  const trimmed = f.q === null ? null : f.q.trim();
  const needle = trimmed === null || trimmed === "" ? null : trimmed;
  const sql =
    `SELECT ${COLUMNS} WHERE s.deleted_at IS NULL AND s.id < $4 AND (s.shared OR s.owner_id = $3) ` +
    "AND ($5::text IS NULL OR s.kind = $5) AND ($6 OR s.archived_at IS NULL) " +
    "AND ($7::text IS NULL OR strpos(lower(s.name), lower($7)) > 0 OR starts_with(lower(s.key), lower($7))) " +
    "AND ($8::bool IS NOT TRUE OR EXISTS (SELECT 1 FROM omz.docs_stars x WHERE x.person_id = $3 " +
    "AND x.target_kind = 'space' AND x.target_id = s.id)) " +
    "AND ($2 OR sl.level IS NOT NULL OR EXISTS ( " +
    "SELECT 1 FROM omz.docs_pages p JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id " +
    "WHERE p.space_id = s.id AND p.deleted_at IS NULL)) " +
    "ORDER BY s.id DESC LIMIT $9";
  const rows = (await state
    .db()
    .sql.unsafe(sql, [
      [...c.keys()],
      c.superAdmin(),
      c.personId(),
      before,
      f.kind,
      f.include_archived ?? false,
      needle,
      f.starred,
      q.fetch(),
    ])) as unknown as SpaceRow[];
  const spaces = rows.map((r) => space(c, r));
  return Page.fromRows(spaces, q, (s: Space) => s.id);
}

/** One space as the caller sees it (404 when hidden). */
export async function fetch(state: AppState, c: Caller, id: string): Promise<Space> {
  const sql = `SELECT ${COLUMNS} WHERE s.id = $4 AND s.deleted_at IS NULL AND (s.shared OR s.owner_id = $3)`;
  const rows = (await state
    .db()
    .sql.unsafe(sql, [[...c.keys()], c.superAdmin(), c.personId(), id])) as unknown as SpaceRow[];
  const row = rows[0];
  if (row === undefined) throw spaceNotFound();
  return space(c, row);
}

/** [`fetch`] of each of `ids` in one query, by id; a space the caller cannot see is left out. */
export async function fetchMany(state: AppState, c: Caller, ids: readonly string[]): Promise<Map<string, Space>> {
  if (ids.length === 0) {
    return new Map();
  }
  const sql = `SELECT ${COLUMNS} WHERE s.id = ANY($4::uuid[]) AND s.deleted_at IS NULL AND (s.shared OR s.owner_id = $3)`;
  const rows = (await state
    .db()
    .sql.unsafe(sql, [[...c.keys()], c.superAdmin(), c.personId(), [...ids]])) as unknown as SpaceRow[];
  return new Map(rows.map((row) => [row.id, space(c, row)]));
}

/** The `ETag` and `Cache-Control` headers of `tag`. */
function cacheHeaders(tag: string): Headers {
  return new Headers(acl.cacheHeaders(tag));
}

/** `docs.space_get`: one space with its home page; `ETag` and 304. */
export async function spaceGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const key = pathString(c, "key");
  caller.read();
  const s = await getSpace(state, caller, key);
  const body = jsonText(s);
  const tag = acl.etag([new TextEncoder().encode(body)]);
  const headers = cacheHeaders(tag);
  if (acl.notModified(c.req.raw.headers, tag)) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("content-type", "application/json");
  return new Response(body, { status: 200, headers });
}

/** The space `key` plus its home page summary. */
export async function getSpace(state: AppState, c: Caller, key: string): Promise<Space> {
  const a = await acl.space(state, c, key);
  const s = await fetch(state, c, a.space_id);
  if (s.home_page_id !== null) {
    try {
      s.home_page = await pageReads.summary(state, c, s.home_page_id);
    } catch {
      // `.ok()`: no summary, no home_page.
    }
  }
  return s;
}

function keyError(): OmzError {
  return OmzError.field(
    "docs_space_key_invalid",
    "key",
    "Use 2 to 16 characters: an upper-case letter, then upper-case letters or digits, like ENG",
  );
}

/** Keys of deleted spaces stay reserved until the space is purged. */
function keyTaken(): OmzError {
  return OmzError.field("docs_space_key_taken", "key", "Another space uses this key");
}

function noAdmin(): OmzError {
  return OmzError.domain(
    422,
    "docs_space_no_admin",
    "a space needs at least one admin grant",
    "Add an admin grant, for example yourself as person:<your id> at level admin.",
  );
}

/** `struct NewSpace` (`deny_unknown_fields`; `name` and `description` are `#[serde(default)]`). */
export const zNewSpace = serde(
  z.strictObject({
    id: serdeUuid().nullish(),
    key: z.string().nullish(),
    name: z.string().default(""),
    description: z.string().default(""),
    icon: z.string().nullish(),
    kind: z.string().nullish(),
    grants: z.array(grants.GrantIn).nullish(),
  }),
  { name: "NewSpace" },
).transform(
    (b): NewSpace => ({
      id: b.id ?? null,
      key: b.key ?? null,
      name: b.name,
      description: b.description,
      icon: b.icon ?? null,
      kind: b.kind ?? null,
      grants: b.grants === null || b.grants === undefined ? null : (b.grants as grants.GrantIn[]),
    }),
  );

/** `struct SpacePatch` (`deny_unknown_fields`, every field an `Option`). */
export const zSpacePatch = serde(
  z.strictObject({
    name: z.string().nullish(),
    description: z.string().nullish(),
    icon: z.string().nullish(),
    home_page_id: serdeUuid().nullish(),
    archived: z.boolean().nullish(),
  }),
  { name: "SpacePatch" },
).transform(
    (p): SpacePatch => ({
      name: p.name ?? null,
      description: p.description ?? null,
      icon: p.icon ?? null,
      home_page_id: p.home_page_id ?? null,
      archived: p.archived ?? null,
    }),
  );

/** `docs.space_create`: a team space (201), or your personal space (200 when it existed). */
export async function spaceCreate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const b = (await readJson(c, zNewSpace)) as NewSpace;
  caller.write();
  const [created, s] = await insert(state, caller, b);
  if (created) {
    events.publishSpace(state, s.id, s.key, "created");
  }
  return json(c, s, created ? 201 : 200);
}

/** Creates a team space (true) or answers the caller's personal space (false = it existed). */
export async function insert(state: AppState, c: Caller, b: NewSpace): Promise<[boolean, Space]> {
  if (b.kind === "personal") {
    return await personal.ensure(state, c);
  }
  if (b.kind !== null && b.kind !== "team") {
    throw OmzError.field("docs_space_kind_invalid", "kind", "Use team or personal");
  }
  checkText(b.name, b.description, b.icon);
  if (b.name.trim() === "") {
    throw OmzError.field("docs_name_required", "name", "A name is required");
  }
  const key = b.key === null ? "" : b.key.trim();
  if (!keyRules.isTeamKey(new TextEncoder().encode(key))) {
    throw keyError();
  }
  const initial = initialGrants(c, b.grants);
  let id: string;
  try {
    id = await createSpace(state, c, b, [key, "team", null], initial);
  } catch (e) {
    throw busy(e);
  }
  return [true, await fetch(state, c, id)];
}

function initialGrants(c: Caller, given: grants.GrantIn[] | null): [string, Level][] {
  if (given === null) {
    return grants.spaceDefaults(c);
  }
  const g = grants.normalizeAll(given);
  if (!g.some(([, l]) => l === Level.Admin)) {
    throw noAdmin();
  }
  const keys = c.keys();
  const mine = g.some(([p, l]) => l === Level.Admin && keys.includes(p));
  if (!mine && !c.superAdmin()) {
    throw lockout();
  }
  return g;
}

/** A client id must be a `UUIDv7`; none mints one. */
export function v7(id: string | null): string {
  if (id === null) return newId();
  if (uuidVersion(id) === 7) return id;
  throw OmzError.field("docs_id_invalid", "id", "Use a version 7 UUID");
}

/** Inserts a space, its access list and its Overview home page in one transaction; returns its id. */
export async function createSpace(
  state: AppState,
  c: Caller,
  b: NewSpace,
  [key, kind, owner]: [string, string, string | null],
  given: [string, Level][],
): Promise<string> {
  const id = v7(b.id);
  return await begin(state, async (tx) => {
    await lockSpaces(tx, [id]);
    await grants.checkNew(tx, state, null, given);
    const aclId = await grants.newAcl(tx, given, c.personId());
    const icon = b.icon !== null && b.icon !== "" ? b.icon : null;
    const rows = (await tx.unsafe(
      "INSERT INTO omz.docs_spaces (id, key, name, description, icon, kind, acl_id, owner_id, created_by) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING RETURNING id",
      [id, key, b.name.trim(), b.description, icon, kind, aclId, owner, c.personId()],
    )) as unknown as { id: string }[];
    const row = rows[0]?.id;
    if (row === undefined) {
      throw await taken(tx, b.id);
    }
    const home = await pages.insertHome(tx, c, row, aclId);
    await audit(tx, c, "docs.space_created", `space:${row}`, {
      kind,
      grants: given.length,
      home_page_id: home,
    });
    return row;
  });
}

async function taken(tx: Tx, id: string | null): Promise<OmzError> {
  if (id === null) {
    return keyTaken();
  }
  try {
    const rows = (await tx.unsafe("SELECT EXISTS (SELECT 1 FROM omz.docs_spaces WHERE id = $1)", [
      id,
    ])) as unknown as { exists: boolean }[];
    return one(rows).exists ? idTaken() : keyTaken();
  } catch (e) {
    return OmzError.from(e);
  }
}

/** Lengths of a space's texts: name (trimmed) 200, description 4000 and icon 64 characters. */
export function checkText(name: string | null, description: string | null, icon: string | null): void {
  const limits: [string, string | null, number][] = [
    ["name", name === null ? null : name.trim(), 200],
    ["description", description, 4000],
    ["icon", icon, 64],
  ];
  const fields: Record<string, string> = {};
  for (const [field, value, max] of limits) {
    if (value !== null && Array.from(value).length > max) {
      fields[field] = `Use at most ${max} characters`;
    }
  }
  if (Object.keys(fields).length === 0) {
    return;
  }
  throw OmzError.invalid(
    "docs_text_too_long",
    "name is at most 200, description 4000 and icon 64 characters",
    fields,
  );
}

/** `docs.space_update`: name, description, icon, home page and archive state (space admins). */
export async function spaceUpdate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const key = pathString(c, "key");
  const p = (await readJson(c, zSpacePatch)) as SpacePatch;
  caller.write();
  adminOf(await acl.space(state, caller, key));
  checkText(p.name, p.description, p.icon);
  let id: string;
  try {
    id = await writeUpdate(state, caller, key, p, c.req.raw.signal);
  } catch (e) {
    throw busy(e);
  }
  return json(c, await fetch(state, caller, id));
}

async function writeUpdate(
  state: AppState,
  c: Caller,
  key: string,
  p: SpacePatch,
  signal?: AbortSignal,
): Promise<string> {
  const [id, spaceKey, didChange] = await beginSpace(
    state,
    c,
    key,
    null,
    async (tx: Tx, a: SpaceAccess): Promise<[string, string, boolean]> => {
      adminOf(a);
      if (p.home_page_id !== null) {
        await checkHome(tx, a.space_id, p.home_page_id);
      }
      const fields = await writeSettings(tx, a.space_id, p);
      const differs = fields.length > 0;
      if (differs) {
        await audit(tx, c, "docs.space_updated", `space:${a.space_id}`, { fields });
      }
      return [a.space_id, a.key, differs];
    },
    signal,
  );
  if (didChange) {
    events.publishSpace(state, id, spaceKey, "updated");
  }
  return id;
}

function homeInvalid(): OmzError {
  return OmzError.domain(
    422,
    "docs_home_page_invalid",
    "home_page_id must name a page of this space that everyone who can view the space can view",
    "Pick a page of this space that is not in the trash and not restricted more narrowly than the space.",
  );
}

async function checkHome(tx: Tx, spaceId: string, page: string): Promise<void> {
  await tx.unsafe("SELECT id FROM omz.docs_pages WHERE id = $1 AND space_id = $2 FOR SHARE", [page, spaceId]);
  const rows = (await tx.unsafe(
    "SELECT EXISTS ( " +
      "SELECT 1 FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
      "WHERE p.id = $2 AND p.space_id = $1 AND p.deleted_at IS NULL " +
      "AND NOT EXISTS ( " +
      "SELECT 1 FROM omz.docs_acl_grants g WHERE g.acl_id = s.acl_id AND g.level < 4 " +
      "AND NOT EXISTS (SELECT 1 FROM omz.docs_acl_grants h WHERE h.acl_id = p.acl_id " +
      "AND (h.principal = g.principal OR h.principal = 'everyone'))))",
    [spaceId, page],
  )) as unknown as { exists: boolean }[];
  if (!one(rows).exists) {
    throw homeInvalid();
  }
}

/** A space's settings as stored. */
export interface Settings {
  name: string;
  description: string;
  icon: string | null;
  home_page_id: string | null;
  archived: boolean;
}

async function writeSettings(tx: Tx, id: string, p: SpacePatch): Promise<string[]> {
  const old = one(
    (await tx.unsafe(
      "SELECT name, description, icon, home_page_id, archived_at IS NOT NULL AS archived " +
        "FROM omz.docs_spaces WHERE id = $1 FOR UPDATE",
      [id],
    )) as unknown as Settings[],
  );
  const next = patched(old, p);
  const fields = changed(old, next);
  if (fields.length === 0) {
    return fields;
  }
  await tx.unsafe(
    "UPDATE omz.docs_spaces SET name = $2, description = $3, icon = $4, home_page_id = $5, " +
      "archived_at = CASE WHEN $6 THEN coalesce(archived_at, now()) END, tree_rev = tree_rev + 1 " +
      "WHERE id = $1",
    [id, next.name, next.description, next.icon, next.home_page_id, next.archived],
  );
  return fields;
}

/** The settings `p` leaves: a blank name keeps the old one, an empty icon clears it. */
export function patched(old: Settings, p: SpacePatch): Settings {
  const trimmed = p.name === null ? null : p.name.trim();
  const name = trimmed === null || trimmed === "" ? null : trimmed;
  const icon = p.icon === null ? old.icon : p.icon === "" ? null : p.icon;
  return {
    name: name ?? old.name,
    description: p.description ?? old.description,
    icon,
    home_page_id: p.home_page_id ?? old.home_page_id,
    archived: p.archived ?? old.archived,
  };
}

/** The names of the settings that differ, in field order. */
export function changed(old: Settings, next: Settings): string[] {
  const all: [string, boolean][] = [
    ["name", old.name !== next.name],
    ["description", old.description !== next.description],
    ["icon", old.icon !== next.icon],
    ["home_page_id", old.home_page_id !== next.home_page_id],
    ["archived", old.archived !== next.archived],
  ];
  return all.filter(([, differs]) => differs).map(([n]) => n);
}

/** Space admins only. */
export function adminOf(a: SpaceAccess): void {
  if (a.level === Level.Admin) {
    return;
  }
  throw levelRequired(Level.Admin);
}

/** 409 `docs_personal_space_kept`: a personal space is never deleted. */
export function personalKept(): OmzError {
  return OmzError.domain(
    409,
    "docs_personal_space_kept",
    "your personal space cannot be deleted",
    "Move its pages to the trash instead; the space itself stays yours.",
  );
}

/** `docs.space_delete`: soft-deletes a space with all its pages (space admins, `?confirm=<key>`). */
export async function spaceDelete(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const key = pathString(c, "key");
  const q = queryParams(c, Confirm);
  caller.write();
  const a = await acl.space(state, caller, key);
  adminOf(a);
  if (a.kind === "personal") {
    throw personalKept();
  }
  if (q.confirm !== key) {
    throw OmzError.badRequest("docs_confirm_required", `add ?confirm=${key} to delete this space`);
  }
  let deleted: Deleted;
  try {
    deleted = await writeDelete(state, caller, key, c.req.raw.signal);
  } catch (e) {
    throw busy(e);
  }
  return json(c, deleted);
}

async function writeDelete(state: AppState, c: Caller, key: string, signal?: AbortSignal): Promise<Deleted> {
  const [id, spaceKey, at] = await beginSpace(
    state,
    c,
    key,
    null,
    async (tx: Tx, a: SpaceAccess): Promise<[string, string, string]> => {
      adminOf(a);
      const row = one(
        (await tx.unsafe(
          "UPDATE omz.docs_spaces SET deleted_at = now(), deleted_by = $2, tree_rev = tree_rev + 1 " +
            "WHERE id = $1 RETURNING deleted_at",
          [a.space_id, c.personId()],
        )) as unknown as { deleted_at: string }[],
      );
      await audit(tx, c, "docs.space_deleted", `space:${a.space_id}`, {});
      return [a.space_id, a.key, row.deleted_at];
    },
    signal,
  );
  events.publishSpace(state, id, spaceKey, "deleted");
  return { id, deleted_at: at };
}

/** `docs.space_restore`: brings back a deleted space (server admins). */
export async function spaceRestore(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const key = pathString(c, "key");
  caller.write();
  if (!caller.superAdmin()) {
    throw OmzError.forbidden("admin");
  }
  const id = await begin(state, async (tx) => {
    const rows = (await tx.unsafe(
      "UPDATE omz.docs_spaces SET deleted_at = NULL, deleted_by = NULL, tree_rev = tree_rev + 1 " +
        "WHERE key = omz.docs_space_key($1) AND deleted_at IS NOT NULL AND shared RETURNING id",
      [key],
    )) as unknown as { id: string }[];
    const restored = rows[0]?.id;
    if (restored === undefined) {
      throw spaceNotFound();
    }
    await audit(tx, caller, "docs.space_restored", `space:${restored}`, {});
    return restored;
  });
  events.publishSpace(state, id, key, "restored");
  return json(c, await fetch(state, caller, id));
}

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/spaces", (c) => spacesList(c, state));
  app.post("/api/v1/docs/spaces", (c) => spaceCreate(c, state));
  app.get("/api/v1/docs/spaces/:key", (c) => spaceGet(c, state));
  app.patch("/api/v1/docs/spaces/:key", (c) => spaceUpdate(c, state));
  app.delete("/api/v1/docs/spaces/:key", (c) => spaceDelete(c, state));
  app.post("/api/v1/docs/spaces/:key/restore", (c) => spaceRestore(c, state));
  return app;
}
