/**
 * Pages: create from Markdown, HTML, JSON or a template; read in every format with its metadata;
 * and the metadata patch.
 * Content saves after creation go through `docs.page_content_put` and `docs.page_ops`.
 */
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";

import {
  type AppState,
  bodyLimit,
  bool,
  type Executor,
  json,
  jsonBody,
  jsonText,
  jsonParam,
  logger,
  newId,
  type OmzEnv,
  OmzError,
  one,
  queryParams,
  rawJson,
  serde,
} from "../../core/index.ts";
import { Doc, type Heading, schemaVersion } from "../../lib/docmodel/index.ts";
import { Caller, Level } from "./caller.ts";
import { auditBreakGlass, pageForUpdateIn, pageOn } from "./db/acl.ts";
import { audit, begin, serdeUuid, snapshot, type Tx } from "./db/index.ts";
import { idRetired, idTaken, pageNotFound } from "./error.ts";
import { publishPage, publishTree } from "./events.ts";
import { pathUuid } from "./http.ts";
import { MAX_BODY_BYTES, MAX_TITLE } from "./limits.ts";
import { tasks as ptasks } from "./blocking_pages.ts";
import { pooled, rawRows } from "./offload.ts";
import { parse, type Prepared, prepare } from "./pages_prepare.ts";

export {
  invalidContent,
  lenient,
  parse,
  type Prepared,
  prepare,
  type PreparedText,
  prepareText,
  render,
  section,
} from "./pages_prepare.ts";
import { bodySavedNamed } from "./m3/mentions/index.ts";
import type { SpaceRef } from "./me.ts";
import { beginSpace, busy, fitsUnder } from "./moves/lock.ts";
import { type Placement, placementIn, slot } from "./moves.ts";
import { type PageRef, type PageSummary, type PersonRef, personRefOf, summariesOn, visibleAncestors } from "./page_reads.ts";
import { record } from "./recent.ts";
import { v7 } from "./spaces.ts";
import { spaceOf as templateSpaceOf, useIn as templateUseIn } from "./templates.ts";
import { pageTrash } from "./trash.ts";

const log = logger("omz_docs::pages");

const WIDTHS = ["narrow", "wide", "full"] as const;

/** How `content` is written. */
export type Format = "json" | "markdown" | "html";

export const Format = {
  /** `ProseMirror` JSON as the document schema defines it. */
  Json: "json",
  /** A Markdown string. */
  Markdown: "markdown",
  /** An HTML string. */
  Html: "html",
  /** `Format::default()`. */
  default(): Format {
    return "json";
  },
} as const;

/** A new page. Absent and null fields are `None`. */
export interface NewPage {
  /** A client-minted `UUIDv7` (optional). */
  id?: string | null;
  space_key: string;
  /** Null or absent: the top of the space. */
  parent_id?: string | null;
  after_id?: string | null;
  before_id?: string | null;
  title?: string | null;
  icon?: string | null;
  /** narrow (default) | wide | full */
  width?: string | null;
  /** Start from this template (its content; `content` is then ignored). */
  template_id?: string | null;
  content?: unknown;
  format?: Format;
}

/** Page metadata to change; absent fields stay. */
export interface PagePatch {
  title?: string | null;
  /** An empty string clears it. */
  icon?: string | null;
  /** narrow | wide | full */
  width?: string | null;
  /** true marks the page verified by you now; false clears it. */
  verified?: boolean | null;
  /** Page admins: the person who owns the page. */
  owner_id?: string | null;
  /** current | archived */
  status?: string | null;
}

/** `?format=&visit=&block=` of `docs.page_get`. */
export interface PageQuery {
  /** json (default) | markdown | html | text | none */
  format: string | null;
  /** false = do not record a visit. */
  visit: boolean | null;
  /** Only this block (a heading: its whole section). */
  block: string | null;
}

/** Who verified a page and when. */
export interface Verified {
  at: string;
  by: PersonRef | null;
}

/** A page with its metadata and content (the summary's fields come first, flattened). */
export type DocPage = PageSummary & {
  space: SpaceRef;
  /** Root first; ancestors you cannot view are skipped. */
  ancestors: PageRef[];
  width: string;
  verified: Verified | null;
  owner: PersonRef | null;
  created_by: PersonRef | null;
  created_at: string;
  updated_at: string;
  content_rev: number;
  outline: Heading[];
  my_level: Level;
  starred: boolean;
  watching: boolean;
  format: string;
  content: unknown;
  schema_version: number;
};

function isSome<T>(v: T | null | undefined): v is T {
  return v !== undefined && v !== null;
}

async function rows<T>(db: Executor, sql: string, params: unknown[]): Promise<T[]> {
  return (await db.unsafe(sql, params as never[])) as unknown as T[];
}

function charCount(s: string): number {
  let n = 0;
  for (const _ of s) n += 1;
  return n;
}

function bad(code: string, message: string): OmzError {
  return OmzError.badRequest(code, message);
}


/** Title at most 500 and icon at most 64 characters. */
export function checkLengths(title: string | null, icon: string | null): void {
  if (title !== null && charCount(title.trim()) > MAX_TITLE) {
    throw OmzError.field("docs_text_too_long", "title", "Use at most 500 characters");
  }
  if (icon !== null && charCount(icon) > 64) {
    throw OmzError.field("docs_text_too_long", "icon", "Use at most 64 characters");
  }
}

export function checkedWidth(width: string | null): string {
  const w = width ?? "narrow";
  if ((WIDTHS as readonly string[]).includes(w)) return w;
  throw OmzError.field("docs_width_invalid", "width", "Use narrow, wide or full");
}

/** `enum Format` on the wire. */
export const FormatSchema = serde(z.enum(["json", "markdown", "html"]), { name: "Format" });

/** `struct NewPage` (`deny_unknown_fields`; `format` is `#[serde(default)]`). */
export const NewPageSchema = serde(
  z.strictObject({
    id: serdeUuid().nullish(),
    space_key: z.string(),
    parent_id: serdeUuid().nullish(),
    after_id: serdeUuid().nullish(),
    before_id: serdeUuid().nullish(),
    title: z.string().nullish(),
    icon: z.string().nullish(),
    width: z.string().nullish(),
    template_id: serdeUuid().nullish(),
    content: z.unknown().nullish(),
    format: FormatSchema.default("json"),
  }),
  { name: "NewPage" },
);

/** `struct PagePatch` (`deny_unknown_fields`, every field an `Option`). */
export const PagePatchSchema = serde(
  z.strictObject({
    title: z.string().nullish(),
    icon: z.string().nullish(),
    width: z.string().nullish(),
    verified: z.boolean().nullish(),
    owner_id: serdeUuid().nullish(),
    status: z.string().nullish(),
  }),
  { name: "PagePatch" },
);

/** `struct PageQuery` as serde_urlencoded reads it. */
export const PageQuerySchema = serde(
  z.object({ format: z.string().nullish(), visit: bool().nullish(), block: z.string().nullish() }),
  { name: "PageQuery" },
).transform((q): PageQuery => ({ format: q.format ?? null, visit: q.visit ?? null, block: q.block ?? null }));

/** POST /api/v1/docs/pages (`docs.page_create`). */
export async function pageCreate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const b = await jsonBody(c, NewPageSchema);
  caller.write();
  const page = await create(state, caller, b as NewPage, c.req.raw.signal);
  return json(c, page, 201);
}

/** Creates a page and answers it without content (format none). */
/**
 * `signal` is the request's: a client that goes away while the tree lock is awaited ends the write uncommitted,
 * as axum dropping the handler future did.
 */
export async function create(state: AppState, caller: Caller, b: NewPage, signal?: AbortSignal): Promise<DocPage> {
  const width = checkedWidth(b.width ?? null);
  checkLengths(b.title ?? null, b.icon ?? null);
  const content = isSome(b.template_id) ? null : (b.content ?? null);
  // The blocking pool parses and prepares content. It also extracts body text and mentions for notices.
  const made = content === null ? null : await newContent(b.format ?? Format.default(), content, signal);
  const prepared = made === null ? null : made.prepared;
  const id = v7(b.id ?? null);
  let space: string;
  try {
    space = await writeNew(state, caller, id, b, width, prepared, signal);
  } catch (e) {
    throw busy(e);
  }
  await publishTree(state, space, id, "created");
  if (made !== null) {
    try {
      await bodySavedNamed(state, caller, id, made.prepared.text, made.mentions);
    } catch (e) {
      log.warn("mention notices of a new page failed", { page: id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return read(state, caller, id, bare());
}

/** A new page's `content` parsed and prepared in the blocking pool, with the people it mentions. */
async function newContent(
  format: Format,
  content: unknown,
  signal: AbortSignal | undefined,
): Promise<{ prepared: Prepared; mentions: string[] }> {
  if (format !== "json" && typeof content !== "string") {
    // `content must be a string`, refused before any work.
    parse(format, content);
  }
  const text = typeof content === "string" && format !== "json" ? content : jsonText(content);
  const out = await pooled(ptasks, "pageCreate", text.length, { format, text }, { signal });
  return {
    prepared: { json: rawJson(out.json), text: out.text, outline: rawJson(out.outline) },
    mentions: out.mentions,
  };
}

function bare(): PageQuery {
  return { format: "none", visit: false, block: null };
}

async function writeNew(
  state: AppState,
  c: Caller,
  id: string,
  b: NewPage,
  width: string,
  prepared: Prepared | null,
  signal: AbortSignal | undefined,
): Promise<string> {
  const templateSpace = await templateSpaceOf(state, b.template_id ?? null);
  return beginSpace(
    state,
    c,
    b.space_key,
    templateSpace,
    async (tx, space) => {
      const templateId = b.template_id ?? null;
      const p =
        templateId !== null
          ? await templateUseIn(tx, c, templateId, space, signal)
          : prepared !== null
            ? prepared
            : prepare(Doc.empty());
      const at = await placementIn(tx, c, space, b.parent_id ?? null);
      await fitsUnder(tx, at.parent_id, 0);
      const position = await slot(tx, c, at, [b.after_id ?? null, b.before_id ?? null], null);
      const title = isSome(b.title) ? b.title.trim() : "";
      const icon = isSome(b.icon) && b.icon !== "" ? b.icon : null;
      await insertRow(tx, c, at, [id, title, icon, width, position], p);
      const data: Record<string, unknown> = { space_id: at.space_id };
      if (templateId !== null) data["template_id"] = templateId;
      await audit(tx, c, "docs.page_created", `page:${id}`, data);
      return at.space_id;
    },
    signal,
  );
}

/** A page row's columns as `insertRow` takes them: id, title, icon, width, position. */
export type RowFields = [id: string, title: string, icon: string | null, width: string, position: string];

/** Inserts a page row under the tree lock; a used id is `409 docs_id_taken`, a retired one `409 docs_id_retired`. */
export async function insertRow(tx: Tx, c: Caller, at: Placement, row: RowFields, p: Prepared): Promise<void> {
  const [id, title, icon, width, position] = row;
  const inserted = await tx.unsafe(
    "INSERT INTO omz.docs_pages (id, space_id, parent_id, position, title, icon, width, acl_id, owner_id, " +
      "created_by, created_api_key_id, created_via_agent, updated_by, updated_api_key_id, updated_via_agent, " +
      "content_json, content_text, outline, content_rev) " +
      "SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10, $11, $9, $10, $11, $12, $13, $14, 1 " +
      "WHERE NOT EXISTS (SELECT 1 FROM omz.docs_purged_page_ids r WHERE r.id = $1) " +
      "ON CONFLICT (id) DO NOTHING",
    [
      id,
      at.space_id,
      at.parent_id,
      position,
      title,
      icon,
      width,
      at.acl_id,
      c.personId(),
      c.apiKeyId(),
      c.viaAgent(),
      jsonParam(tx, p.json),
      p.text,
      jsonParam(tx, p.outline),
    ] as never[],
  );
  if (inserted.count === 0) {
    throw await notInserted(tx, id);
  }
}

async function notInserted(tx: Tx, id: string): Promise<OmzError> {
  try {
    const r = one(
      await rows<{ exists: boolean }>(
        tx,
        "SELECT EXISTS (SELECT 1 FROM omz.docs_purged_page_ids WHERE id = $1)",
        [id],
      ),
    );
    return r.exists ? idRetired() : idTaken();
  } catch (e) {
    return OmzError.from(e);
  }
}

/** A new space's Overview home page, in the space's transaction. */
export async function insertHome(tx: Tx, c: Caller, spaceId: string, aclId: string): Promise<string> {
  const at: Placement = { space_id: spaceId, space_key: "", parent_id: null, acl_id: aclId };
  const id = newId();
  await insertRow(tx, c, at, [id, "Overview", null, "narrow", "a0"], prepare(Doc.empty()));
  await tx.unsafe("UPDATE omz.docs_spaces SET home_page_id = $2 WHERE id = $1", [spaceId, id]);
  return id;
}

/** GET /api/v1/docs/pages/{id} (`docs.page_get`). */
export async function pageGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const q = queryParams(c, PageQuerySchema);
  caller.read();
  return json(c, await read(state, caller, id, q, c.req.raw.signal));
}

interface MetaRow {
  space_name: string;
  space_icon: string | null;
  width: string;
  verified_at: string | null;
  verified_by: unknown;
  owner: unknown;
  created_by: unknown;
  created_at: string;
  updated_at: string;
  content_rev: number;
  /** The column's bytes, parsed in the blocking pool */
  content_json: Uint8Array;
  outline: unknown;
  starred: boolean;
  watching: boolean;
}

const READ_FORMATS = ["json", "markdown", "html", "text", "none"];

/** One page as `docs.page_get` answers it. */
export async function read(
  state: AppState,
  c: Caller,
  id: string,
  q: PageQuery,
  signal?: AbortSignal,
): Promise<DocPage> {
  const format = q.format ?? "json";
  if (!READ_FORMATS.includes(format)) {
    throw bad("docs_format_invalid", "format must be json, markdown, html, text or none");
  }
  const { access, summary, meta } = await snapshot(state, async (snap) => {
    const found = await pageOn(snap, c, id);
    const own = (await summariesOn(snap, c, [id], false, false)).pop();
    if (own === undefined) throw pageNotFound();
    const row = one(
      (await rawRows(
        snap.unsafe(
        "SELECT s.name AS space_name, s.icon AS space_icon, p.width, p.verified_at, " +
          "omz.docs_person_json(p.verified_by) AS verified_by, omz.docs_person_json(p.owner_id) AS owner, " +
          "omz.docs_person_json(p.created_by) AS created_by, p.created_at, p.updated_at, p.content_rev, " +
          "p.content_json, p.outline, " +
          "EXISTS (SELECT 1 FROM omz.docs_stars x WHERE x.person_id = $2 AND x.target_kind = 'page' " +
          "AND x.target_id = p.id) AS starred, " +
          "EXISTS (SELECT 1 FROM omz.docs_watchers x WHERE x.person_id = $2 AND x.target_kind = 'page' " +
          "AND x.target_id = p.id) AS watching " +
          "FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id WHERE p.id = $1",
        [id, c.personId()],
        ),
        ["content_json"],
      )) as unknown as MetaRow[],
    );
    return { access: found, summary: own, meta: row };
  });
  const ancestors = await visibleAncestors(state, c, id);
  // `lenient`, `section` and `render` in the blocking pool: the stored page arrives as its bytes and the content
  // comes back as core's JSON text (format json) or the rendered string.
  const args = { content: meta.content_json, block: q.block, format };
  const worked = await pooled(ptasks, "pageRender", meta.content_json.byteLength, args, { signal });
  if ("missing" in worked) throw OmzError.notFound("block");
  const content = "json" in worked ? rawJson(worked.json) : worked.value;
  await auditBreakGlass(state, c, access);
  if (q.visit ?? true) {
    await record(state.db().sql, c.personId(), id, false);
  }
  return {
    ...summary,
    space: {
      id: access.space_id,
      key: access.space_key,
      name: meta.space_name,
      icon: meta.space_icon,
    },
    ancestors,
    width: meta.width,
    verified: meta.verified_at === null ? null : { at: meta.verified_at, by: personRefOf(meta.verified_by) },
    owner: personRefOf(meta.owner),
    created_by: personRefOf(meta.created_by),
    created_at: meta.created_at,
    updated_at: meta.updated_at,
    content_rev: Number(meta.content_rev),
    outline: outlineOf(meta.outline),
    my_level: access.level,
    starred: meta.starred,
    watching: meta.watching,
    format,
    content,
    schema_version: schemaVersion(),
  };
}

/** `serde_json::from_value::<Vec<Heading>>(v).unwrap_or_default()`: any element that does not fit empties it. */
export function outlineOf(v: unknown): Heading[] {
  if (!Array.isArray(v)) return [];
  const out: Heading[] = [];
  for (const item of v) {
    const h = headingOf(item);
    if (h === null) return [];
    out.push(h);
  }
  return out;
}

function optStr(v: unknown): string | null | false {
  if (v === undefined || v === null) return null;
  return typeof v === "string" ? v : false;
}

function headingOf(item: unknown): Heading | null {
  let level: unknown;
  let text: unknown;
  let id: unknown;
  let blockId: unknown;
  if (Array.isArray(item)) {
    if (item.length !== 4) return null;
    [level, text, id, blockId] = item as unknown[];
  } else if (typeof item === "object" && item !== null) {
    const o = item as Record<string, unknown>;
    if (!Object.hasOwn(o, "level") || !Object.hasOwn(o, "text")) return null;
    level = o["level"];
    text = o["text"];
    id = Object.hasOwn(o, "id") ? o["id"] : null;
    blockId = Object.hasOwn(o, "blockId") ? o["blockId"] : null;
  } else {
    return null;
  }
  if (typeof level !== "number" || !Number.isInteger(level) || level < 0 || level > 255) return null;
  if (typeof text !== "string") return null;
  const i = optStr(id);
  const b = optStr(blockId);
  if (i === false || b === false) return null;
  return { level, text, id: i, blockId: b };
}

/** PATCH /api/v1/docs/pages/{id} (`docs.page_update`). */
export async function pageUpdate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const p: PagePatch = await jsonBody(c, PagePatchSchema);
  caller.write();
  checkPatch(p);
  await checkOwner(state, p);
  const a = await begin(state, async (tx) => {
    const found = await pageForUpdateIn(tx, caller, id);
    found.require(neededFor(p));
    await writePatch(tx, caller, id, p);
    await audit(tx, caller, "docs.page_updated", `page:${id}`, { fields: patchFields(p) });
    return found;
  });
  if (isSome(p.title) || isSome(p.icon)) {
    await publishTree(state, a.space_id, id, "renamed");
  }
  publishPage(state, id, a.space_id, "meta");
  return json(c, await read(state, caller, id, bare()));
}

export function neededFor(p: PagePatch): Level {
  return isSome(p.owner_id) ? Level.Admin : Level.Edit;
}

export function checkPatch(p: PagePatch): void {
  if (isSome(p.width)) {
    checkedWidth(p.width);
  }
  if (isSome(p.status) && p.status !== "current" && p.status !== "archived") {
    throw OmzError.field("docs_status_invalid", "status", "Use current or archived");
  }
  checkLengths(p.title ?? null, p.icon ?? null);
}

async function checkOwner(state: AppState, p: PagePatch): Promise<void> {
  if (!isSome(p.owner_id)) return;
  const r = one(
    await rows<{ exists: boolean }>(
      state.db().sql,
      "SELECT EXISTS (SELECT 1 FROM omz.people WHERE id = $1 AND active)",
      [p.owner_id],
    ),
  );
  if (!r.exists) {
    throw OmzError.field("docs_owner_invalid", "owner_id", "Choose an active person");
  }
}

async function writePatch(tx: Tx, c: Caller, id: string, p: PagePatch): Promise<void> {
  await tx.unsafe(
    "UPDATE omz.docs_pages SET title = coalesce(btrim($2), title), " +
      "icon = CASE WHEN $3::text IS NULL THEN icon ELSE nullif($3, '') END, " +
      "width = coalesce($4, width), " +
      "verified_at = CASE WHEN $5::bool IS NULL THEN verified_at WHEN $5 THEN now() END, " +
      "verified_by = CASE WHEN $5::bool IS NULL THEN verified_by WHEN $5 THEN $6 END, " +
      "owner_id = coalesce($7, owner_id), status = coalesce($8, status), " +
      "updated_by = $6, updated_api_key_id = $9, updated_via_agent = $10 " +
      "WHERE id = $1",
    [
      id,
      p.title ?? null,
      p.icon ?? null,
      p.width ?? null,
      p.verified ?? null,
      c.personId(),
      p.owner_id ?? null,
      p.status ?? null,
      c.apiKeyId(),
      c.viaAgent(),
    ] as never[],
  );
}

export function patchFields(p: PagePatch): string[] {
  const named: [string, boolean][] = [
    ["title", isSome(p.title)],
    ["icon", isSome(p.icon)],
    ["width", isSome(p.width)],
    ["verified", isSome(p.verified)],
    ["owner_id", isSome(p.owner_id)],
    ["status", isSome(p.status)],
  ];
  return named.filter(([, set]) => set).map(([n]) => n);
}

/** `PUT /pages/{id}` was v0.1's content save: `405 docs_method_moved`. */
export function pagePutMovedError(): OmzError {
  return OmzError.domain(
    405,
    "docs_method_moved",
    "PUT /api/v1/docs/pages/{id} no longer saves content",
    "use docs.page_content_put (PUT /api/v1/docs/pages/{id}/content) for content, docs.page_update " +
      "(PATCH) for metadata",
  );
}

/** PUT /api/v1/docs/pages/{id}: the old content save answers `405 docs_method_moved`. */
export async function pagePutMoved(_c: Context<OmzEnv>, _state: AppState): Promise<Response> {
  throw pagePutMovedError();
}

/** The routes of this file; every one reads bodies up to `MAX_BODY_BYTES`. */
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  const limit = bodyLimit(MAX_BODY_BYTES);
  app.post("/api/v1/docs/pages", limit, (c) => pageCreate(c, state));
  app.get("/api/v1/docs/pages/:id", limit, (c) => pageGet(c, state));
  app.patch("/api/v1/docs/pages/:id", limit, (c) => pageUpdate(c, state));
  app.put("/api/v1/docs/pages/:id", limit, (c) => pagePutMoved(c, state));
  app.delete("/api/v1/docs/pages/:id", limit, (c) => pageTrash(c, state));
  return app;
}
