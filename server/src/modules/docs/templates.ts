/**
 * Templates: global ones (server admins write them, everyone uses them) and space ones (space admins write them,
 * the space's viewers use them). A page made from a template starts from its content.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";

import {
  type Executor,
  MAX_UUID,
  OmzError,
  Page,
  RowNotFound,
  json,
  jsonBody,
  jsonParam,
  jsonText,
  queryParams,
  rawJson,
  serde,
  type AppState,
  type OmzEnv,
} from "../../core/index.ts";
import { Doc } from "../../lib/docmodel/index.ts";

import { Caller, Level } from "./caller.ts";
import * as acl from "./db/acl.ts";
import { audit, begin, serdeUuid, type Tx } from "./db/index.ts";
import { idTaken, levelRequired, pageNotFound, spaceNotFound } from "./error.ts";
import { pathUuid } from "./http.ts";
import type { SpaceRef } from "./me.ts";
import { busy } from "./moves/lock.ts";
import { Paged, type PersonRef, personRefOf } from "./page_reads.ts";
import * as pages from "./pages.ts";
import { type DocPage, Format, type NewPage, parse } from "./pages.ts";
import { uuidKey, v7 } from "./spaces.ts";
import * as widen from "./widen.ts";
import { Audience } from "./widen.ts";
import { type TemplatePrepared, type TemplateSource, tasks as ttasks } from "./blocking_templates.ts";
import { pooled, rawRows } from "./offload.ts";

/** A template source's input bytes (its size for the pool). */
function sourceBytes(src: TemplateSource): number {
  return "doc" in src ? src.doc.byteLength : "content" in src ? src.content.byteLength : 0;
}

async function rows<T>(ex: Executor, sql: string, params: unknown[]): Promise<T[]> {
  return (await ex.unsafe(sql, params as never[])) as unknown as T[];
}

function charCount(s: string): number {
  return [...s].length;
}

/** A template; `content` only when one is read. */
export interface Template {
  id: string;
  /** Null for a global template. */
  space: SpaceRef | null;
  slug: string | null;
  name: string;
  description: string;
  icon: string | null;
  category: string;
  created_by: PersonRef | null;
  updated_at: string;
  /** Absent unless the template is read with its content. */
  content?: unknown;
}

/** A new template: content as JSON, Markdown, or copied from a page. */
export const NewTemplateSchema = serde(
  z.strictObject({
  id: serdeUuid().nullish(),
  /** The space it belongs to; absent = a global template (server admins). */
  space_key: z.string().nullish(),
  name: z.string(),
  description: z.string().nullish(),
  icon: z.string().nullish(),
  category: z.string().nullish(),
  content: z.unknown().nullish(),
  markdown: z.string().nullish(),
  /** Take the content of this page (edit on it). */
  from_page_id: serdeUuid().nullish(),
  /** Save it even though more people could read the page's text (admin on the page). */
  widen: z.boolean().nullish(),
  /** Check only: answers 200 {"widens"} without writing. */
  dry_run: z.boolean().nullish(),
  }),
  { name: "NewTemplate" },
);

/** A new template. */
export interface NewTemplate {
  id: string | null;
  space_key: string | null;
  name: string;
  description: string | null;
  icon: string | null;
  category: string | null;
  content: unknown;
  markdown: string | null;
  from_page_id: string | null;
  widen: boolean | null;
  dry_run: boolean | null;
}

function newTemplate(v: z.output<typeof NewTemplateSchema>): NewTemplate {
  return {
    id: v.id ?? null,
    space_key: v.space_key ?? null,
    name: v.name,
    description: v.description ?? null,
    icon: v.icon ?? null,
    category: v.category ?? null,
    content: v.content ?? null,
    markdown: v.markdown ?? null,
    from_page_id: v.from_page_id ?? null,
    widen: v.widen ?? null,
    dry_run: v.dry_run ?? null,
  };
}

/** Template fields to change; absent fields stay. */
export const TemplatePatchSchema = serde(
  z.strictObject({
  name: z.string().nullish(),
  description: z.string().nullish(),
  /** An empty string clears it. */
  icon: z.string().nullish(),
  category: z.string().nullish(),
  content: z.unknown().nullish(),
  markdown: z.string().nullish(),
  }),
  { name: "TemplatePatch" },
);

/** Template fields to change; null = keep. */
export interface TemplatePatch {
  name: string | null;
  description: string | null;
  icon: string | null;
  category: string | null;
  content: unknown;
  markdown: string | null;
}

function templatePatch(v: z.output<typeof TemplatePatchSchema>): TemplatePatch {
  return {
    name: v.name ?? null,
    description: v.description ?? null,
    icon: v.icon ?? null,
    category: v.category ?? null,
    content: v.content ?? null,
    markdown: v.markdown ?? null,
  };
}

/** Where a page made from a template goes. */
export const UseTemplateSchema = serde(
  z.strictObject({
  space_key: z.string(),
  parent_id: serdeUuid().nullish(),
  after_id: serdeUuid().nullish(),
  before_id: serdeUuid().nullish(),
  title: z.string().nullish(),
  }),
  { name: "UseTemplate" },
);

/** Where a page made from a template goes. */
export interface UseTemplate {
  space_key: string;
  parent_id: string | null;
  after_id: string | null;
  before_id: string | null;
  title: string | null;
}

/** `?space=&category=` of the template list. */
export interface TemplateFilter {
  /** Also list this space's templates (its key). */
  space: string | null;
  category: string | null;
}

export const TemplateFilterSchema = serde(
  z.object({ space: z.string().nullish(), category: z.string().nullish() }),
  { name: "TemplateFilter" },
).transform((f): TemplateFilter => ({ space: f.space ?? null, category: f.category ?? null }));

/** One page of templates. */
export interface TemplatePage {
  items: Template[];
  next_cursor: string | null;
}

/** What a dry run found. */
export interface Widens {
  widens: boolean;
}

interface Row {
  id: string;
  space_id: string | null;
  space_key: string | null;
  space_name: string | null;
  space_icon: string | null;
  slug: string | null;
  name: string;
  description: string;
  icon: string | null;
  category: string;
  created_by: unknown;
  updated_at: string;
  space_level: number;
}

const SELECT =
  "SELECT t.id, t.space_id, s.key AS space_key, s.name AS space_name, s.icon AS space_icon, t.slug, t.name, t.description, t.icon, t.category, omz.docs_person_json(t.created_by) AS created_by, t.updated_at, coalesce((SELECT l.level FROM omz.docs_acl_levels($2) l WHERE l.acl_id = s.acl_id), 0)::int2 AS space_level FROM omz.docs_templates t LEFT JOIN omz.docs_spaces s ON s.id = t.space_id";

function template(r: Row, content: unknown): Template {
  const space: SpaceRef | null =
    r.space_id !== null && r.space_key !== null && r.space_name !== null
      ? { id: r.space_id, key: r.space_key, name: r.space_name, icon: r.space_icon }
      : null;
  const t: Template = {
    id: r.id,
    space,
    slug: r.slug,
    name: r.name,
    description: r.description,
    icon: r.icon,
    category: r.category,
    created_by: personRefOf(r.created_by),
    updated_at: r.updated_at,
  };
  if (content !== null && content !== undefined) {
    t.content = content;
  }
  return t;
}

/** Unknown, deleted, or in a space the caller cannot view: one answer. */
export function notFound(): OmzError {
  return OmzError.notFound("template");
}

function superOnly(c: Caller): void {
  if (!c.superAdmin()) {
    throw OmzError.forbidden("admin");
  }
}

/** `level < Some(Level::Admin)` over an optional level (None sorts first). */
function belowAdmin(level: Level | null): boolean {
  return level === null || Level.rank(level) < Level.rank(Level.Admin);
}

/** Global templates go anywhere; a space template needs view of its space, and admin there to leave it. */
export function decide(c: Caller, space: string | null, spaceLevel: number, target: string | null): void {
  if (space === null) {
    return;
  }
  const [level] = acl.effective(c, spaceLevel, spaceLevel);
  if (level === null) {
    throw notFound();
  }
  if (target !== null && target !== space && belowAdmin(level)) {
    throw levelRequired(Level.Admin);
  }
}

async function visible(conn: Executor, c: Caller, id: string, lock: string): Promise<Row> {
  const sql = `${SELECT} WHERE t.id = $1 AND t.deleted_at IS NULL AND (t.space_id IS NULL OR (s.deleted_at IS NULL AND (s.shared OR s.owner_id = $3))) ${lock}`;
  const found = await rows<Row>(conn, sql, [id, c.keys(), c.personId()]);
  const row = found[0];
  if (row === undefined) {
    throw notFound();
  }
  decide(c, row.space_id, row.space_level, null);
  return row;
}

/** The space of template `id`, so a page insert can take that space's tree lock too. */
export async function spaceOf(state: AppState, id: string | null): Promise<string | null> {
  if (id === null) {
    return null;
  }
  const found = await rows<{ space_id: string | null }>(
    state.db().sql,
    "SELECT space_id FROM omz.docs_templates WHERE id = $1 AND deleted_at IS NULL",
    [id],
  );
  return found[0]?.space_id ?? null;
}

/**
 * Template `id`'s content is read inside the page insert transaction for caller `c` and target space `target`.
 * The blocking pool prepares the content as page columns.
 */
export async function useIn(
  tx: Tx,
  c: Caller,
  id: string,
  target: acl.SpaceAccess,
  signal?: AbortSignal,
): Promise<pages.Prepared> {
  const found = await rawRows(
    tx.unsafe(
      "SELECT t.space_id, t.content_json, coalesce((SELECT l.level FROM omz.docs_acl_levels($2) l WHERE l.acl_id = s.acl_id), 0)::int2 FROM omz.docs_templates t LEFT JOIN omz.docs_spaces s ON s.id = t.space_id WHERE t.id = $1 AND t.deleted_at IS NULL AND (t.space_id IS NULL OR (s.deleted_at IS NULL AND (s.shared OR s.owner_id = $3))) FOR SHARE OF t",
      [id, c.keys(), c.personId()] as never[],
    ),
    ["content_json"],
  );
  const row = found[0];
  if (row === undefined) {
    throw notFound();
  }
  decide(c, row["space_id"] as string | null, row["coalesce"] as number, target.space_id);
  const content = row["content_json"] as Uint8Array;
  return prepared(await pooled(ttasks, "templatePrepare", content.byteLength, { content }, { signal }));
}

/** A pool task's prepared columns as `insert_row` binds them. */
function prepared(p: TemplatePrepared): pages.Prepared {
  return { json: rawJson(p.json), text: p.text, outline: rawJson(p.outline) };
}

/**
 * [`bodyDoc`] in the blocking pool: the parsed document ([`docWire`] bytes), null when the body sends neither.
 * The both-sent refusal and a non-JSON-able body come first, as in [`bodyDoc`].
 */
export async function bodyWire(content: unknown, markdown: string | null, signal?: AbortSignal): Promise<Uint8Array | null> {
  const hasContent = content !== null && content !== undefined;
  if (hasContent && markdown !== null) {
    throw OmzError.badRequest("docs_template_invalid", "send content or markdown, not both");
  }
  if (hasContent) {
    const text = jsonText(content);
    return pooled(ttasks, "templateParse", text.length, { format: "json", text }, { signal });
  }
  if (markdown !== null) {
    return pooled(ttasks, "templateParse", markdown.length, { format: "markdown", text: markdown }, { signal });
  }
  return null;
}

/** `docs.templates_list`: list templates. */
export async function templatesList(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const paged = Paged.extract(c);
  const f = queryParams(c, TemplateFilterSchema);
  caller.read();
  const q = paged.list();
  let space: string | null = null;
  if (f.space !== null) {
    const s = await acl.space(state, caller, f.space);
    if (s.level === null) {
      throw spaceNotFound();
    }
    space = s.space_id;
  }
  const before = q.cursorKey<string>(uuidKey) ?? MAX_UUID;
  const sql = `${SELECT} WHERE t.deleted_at IS NULL AND (t.space_id IS NULL OR t.space_id = $1) AND ($3::text IS NULL OR t.category = $3) AND t.id < $4 ORDER BY t.id DESC LIMIT $5`;
  const found = await rows<Row>(state.db().sql, sql, [space, caller.keys(), f.category, before, q.fetch()]);
  const items = found.map((r) => template(r, null));
  const page = Page.fromRows(items, q, (t) => t.id);
  const out: TemplatePage = { items: page.items, next_cursor: page.next_cursor };
  return json(c, out);
}

/** `docs.template_get`: a template with its content. */
export async function templateGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.read();
  return json(c, await read(state, caller, id, c.req.raw.signal));
}

async function read(state: AppState, c: Caller, id: string, signal?: AbortSignal): Promise<Template> {
  // One pooled connection for both reads (`pool().acquire()`), released when done.
  const conn = await state.db().sql.reserve();
  try {
    const row = await visible(conn, c, id, "");
    const found = await rawRows(conn.unsafe("SELECT content_json FROM omz.docs_templates WHERE id = $1", [id]), [
      "content_json",
    ]);
    const stored = found[0];
    if (stored === undefined) {
      throw OmzError.db(new RowNotFound());
    }
    const content = stored["content_json"] as Uint8Array;
    const text = await pooled(ttasks, "templateJson", content.byteLength, { content }, { signal });
    return template(row, rawJson(text));
  } finally {
    conn.release();
  }
}

function bounded(field: string, v: string, max: number): string {
  const t = v.trim();
  if (t === "" || charCount(t) > max) {
    throw OmzError.field("docs_template_invalid", field, `Use 1 to ${max} characters`);
  }
  return t;
}

/** Name 1-200, category 1-64, description up to 2000 and icon up to 64 characters. */
export function checkFields(
  name: string | null,
  desc: string | null,
  icon: string | null,
  cat: string | null,
): void {
  if (name !== null) {
    bounded("name", name, 200);
  }
  if (cat !== null) {
    bounded("category", cat, 64);
  }
  if (desc !== null && charCount(desc) > 2000) {
    throw OmzError.field("docs_template_invalid", "description", "Use at most 2000 characters");
  }
  if (icon !== null && charCount(icon) > 64) {
    throw OmzError.field("docs_template_invalid", "icon", "Use at most 64 characters");
  }
}

/** The document a body sends: `content` (JSON) or `markdown`, not both; null when neither. */
export function bodyDoc(content: unknown, markdown: string | null): Doc | null {
  const hasContent = content !== null && content !== undefined;
  if (hasContent && markdown !== null) {
    throw OmzError.badRequest("docs_template_invalid", "send content or markdown, not both");
  }
  if (hasContent) {
    return parse(Format.Json, content as never);
  }
  if (markdown !== null) {
    return parse(Format.Markdown, markdown as never);
  }
  return null;
}

/** `docs.template_create`: create a template from JSON, Markdown or a page. */
export async function templateCreate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const b = newTemplate(await jsonBody(c, NewTemplateSchema));
  caller.write();
  checkFields(b.name, b.description, b.icon, b.category);
  const signal = c.req.raw.signal;
  const own = await bodyWire(b.content, b.markdown, signal);
  if (own !== null && b.from_page_id !== null) {
    throw OmzError.badRequest("docs_template_invalid", "send content, markdown or from_page_id, not several");
  }
  let space: acl.SpaceAccess | null = null;
  if (b.space_key !== null) {
    const s = await acl.space(state, caller, b.space_key);
    s.require(Level.Admin);
    space = s;
  } else {
    superOnly(caller);
  }
  const id = v7(b.id);
  let dry: boolean | null = null;
  try {
    await begin(state, async (tx) => {
      const [src, widens]: [TemplateSource, boolean] =
        b.from_page_id !== null
          ? await fromPage(tx, caller, b.from_page_id, space, b)
          : [own === null ? { empty: true } : { doc: own }, false];
      if (b.dry_run === true) {
        dry = widens;
        throw new Error("docs template dry run: roll back");
      }
      const p = prepared(await pooled(ttasks, "templatePrepare", sourceBytes(src), src, { signal }));
      const inserted = await tx.unsafe(
        "INSERT INTO omz.docs_templates (id, space_id, name, description, icon, category, content_json, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING",
        [
          id,
          space?.space_id ?? null,
          b.name.trim(),
          b.description ?? "",
          b.icon !== null && b.icon !== "" ? b.icon : null,
          b.category === null ? "general" : b.category.trim(),
          jsonParam(tx, p.json),
          caller.personId(),
        ] as never[],
      );
      if (inserted.count === 0) {
        throw idTaken();
      }
      await audit(tx, caller, "docs.template_created", `template:${id}`, { widens });
    });
  } catch (e) {
    if (dry === null) {
      throw e;
    }
    const out: Widens = { widens: dry };
    return json(c, out, 200);
  }
  const t = await read(state, caller, id);
  return json(c, t, 201);
}

async function fromPage(
  tx: Tx,
  c: Caller,
  page: string,
  space: acl.SpaceAccess | null,
  b: NewTemplate,
): Promise<[TemplateSource, boolean]> {
  const a = await acl.pageIn(tx, c, page);
  a.require(Level.Edit);
  const from = await widen.pageReaders(tx, page);
  if (from === null) {
    throw pageNotFound();
  }
  let to: Audience;
  if (space !== null) {
    const r = await widen.spaceReaders(tx, space.space_id);
    if (r === null) {
      throw notFound();
    }
    to = Audience.Readers(r);
  } else {
    to = Audience.Everyone;
  }
  const widens = (await widen.added(tx, from, to)).length > 0;
  if (b.dry_run !== true) {
    let admin: OmzError | null = null;
    try {
      a.require(Level.Admin);
    } catch (e) {
      admin = OmzError.from(e);
    }
    const refused = widen.refused(
      "docs_template_widens",
      "template",
      "An admin of the page can send widen: true to save it anyway.",
    );
    widen.allow(admin, widens, b.widen === true, refused);
  }
  const found = await rawRows(tx.unsafe("SELECT content_json FROM omz.docs_pages WHERE id = $1", [page]), [
    "content_json",
  ]);
  const stored = found[0];
  if (stored === undefined) {
    throw OmzError.db(new RowNotFound());
  }
  return [{ content: stored["content_json"] as Uint8Array }, widens];
}

function mayWrite(c: Caller, row: Row): void {
  if (row.space_id === null) {
    superOnly(c);
    return;
  }
  const [level] = acl.effective(c, row.space_level, row.space_level);
  if (belowAdmin(level)) {
    throw levelRequired(Level.Admin);
  }
}

/** `docs.template_update`: change a template. */
export async function templateUpdate(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const p = templatePatch(await jsonBody(c, TemplatePatchSchema));
  caller.write();
  checkFields(p.name, p.description, p.icon, p.category);
  const signal = c.req.raw.signal;
  const parsed = await bodyWire(p.content, p.markdown, signal);
  const doc =
    parsed === null ? null : prepared(await pooled(ttasks, "templatePrepare", parsed.byteLength, { doc: parsed }, { signal }));
  await begin(state, async (tx) => {
    const row = await visible(tx, caller, id, "FOR UPDATE OF t");
    mayWrite(caller, row);
    await tx.unsafe(
      "UPDATE omz.docs_templates SET name = coalesce(btrim($2), name), description = coalesce($3, description), icon = CASE WHEN $4::text IS NULL THEN icon ELSE nullif($4, '') END, category = coalesce(btrim($5), category), content_json = coalesce($6, content_json) WHERE id = $1",
      [id, p.name, p.description, p.icon, p.category, doc === null ? null : jsonParam(tx, doc.json)] as never[],
    );
    await audit(tx, caller, "docs.template_updated", `template:${id}`, {});
  });
  return json(c, await read(state, caller, id));
}

/** `docs.template_delete`: delete a template. */
export async function templateDelete(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  caller.write();
  await begin(state, async (tx) => {
    const row = await visible(tx, caller, id, "FOR UPDATE OF t");
    mayWrite(caller, row);
    await tx.unsafe("UPDATE omz.docs_templates SET deleted_at = now() WHERE id = $1", [id]);
    await audit(tx, caller, "docs.template_deleted", `template:${id}`, {});
  });
  return c.body(null, 204);
}

/** `docs.template_use`: make a page from a template. */
export async function templateUse(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const caller = await Caller.extract(c, state);
  const id = pathUuid(c, "id");
  const raw = await jsonBody(c, UseTemplateSchema);
  const b: UseTemplate = {
    space_key: raw.space_key,
    parent_id: raw.parent_id ?? null,
    after_id: raw.after_id ?? null,
    before_id: raw.before_id ?? null,
    title: raw.title ?? null,
  };
  caller.write();
  const name = b.title ?? (await read(state, caller, id)).name;
  const page: NewPage = {
    id: null,
    space_key: b.space_key,
    parent_id: b.parent_id,
    after_id: b.after_id,
    before_id: b.before_id,
    title: name,
    icon: null,
    width: null,
    template_id: id,
    content: null,
    format: Format.Json,
  };
  let made: DocPage;
  try {
    made = await pages.create(state, caller, page, c.req.raw.signal);
  } catch (e) {
    throw busy(e);
  }
  return json(c, made, 201);
}

/** The template routes. */
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/templates", (c) => templatesList(c, state));
  app.post("/api/v1/docs/templates", (c) => templateCreate(c, state));
  app.get("/api/v1/docs/templates/:id", (c) => templateGet(c, state));
  app.patch("/api/v1/docs/templates/:id", (c) => templateUpdate(c, state));
  app.delete("/api/v1/docs/templates/:id", (c) => templateDelete(c, state));
  app.post("/api/v1/docs/templates/:id/use", (c) => templateUse(c, state));
  return app;
}
