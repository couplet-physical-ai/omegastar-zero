// Test-only routes for Docs' list views (home, space, search, trash, templates) on the in-memory server: recents with
// filters, spaces CRUD, labels, templates CRUD + use, search with filters, highlights and cursors, trash rules.

import { SCHEMA_VERSION } from "../../schema/spec";
import { ConnectError } from "../../host/connect";
import { fakeId, type FakeDocsServer, type FakeMeta } from "../../data/fake";
import type * as T from "../../data/types";
import { labelPage } from "../../data/fakeLabels";
import { notCut } from "../page/rail/fakePage";

const now = () => new Date().toISOString();
const KEY = /^[A-Z][A-Z0-9]{1,15}$/;
const keyRe = "([A-Z][A-Z0-9]{1,15}|~[a-z0-9._-]+)";
const idRe = "([0-9a-f-]{36})";
const err = (status: number, code: string, message: string, fields?: Record<string, string>) => new ConnectError({ status, code, message, hint: "", ...(fields ? { fields } : {}) });
const notFound = () => err(404, "not_found", "Not found");

/** What the view routes keep beside the server (tests reach in to arrange). */
export interface ViewState {
  /** Page ids the person edited (GET /recent?edited=true). */
  edited: Set<string>;
  superAdmin: boolean;
  /** Who trashed what (defaults to the fake's person). */
  deletedBy: Map<string, T.PersonRef>;
  /** Search hits per page (tests: 3 makes "Load more" appear on 4+ hits). */
  searchPage: number;
}

type Doc = { type?: string; text?: string; content?: Doc[] };
const textOf = (n: Doc | null | undefined): string => (n?.text ?? "") + (n?.content ?? []).map((c) => textOf(c) + (c.type === "paragraph" || c.type === "heading" ? " " : "")).join("");

/** Every place `w` occurs in `s` (case-insensitive) as [start, end) ranges. */
export function ranges(s: string, w: string): [number, number][] {
  const out: [number, number][] = [];
  const lo = s.toLowerCase();
  const q = w.toLowerCase();
  if (!q) return out;
  for (let i = lo.indexOf(q); i >= 0; i = lo.indexOf(q, i + q.length)) out.push([i, i + q.length]);
  return out;
}

const md = (markdown: string) => ({
  type: "doc",
  content: markdown.split(/\n+/).filter(Boolean).map((line) => {
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    return h ? { type: "heading", attrs: { level: h[1]!.length }, content: [{ type: "text", text: h[2] }] } : { type: "paragraph", content: [{ type: "text", text: line }] };
  }),
});

export function installViewRoutes(s: FakeDocsServer, init: Partial<ViewState> = {}): ViewState {
  const st: ViewState = { edited: new Set(), superAdmin: false, deletedBy: new Map(), searchPage: 50, ...init };
  const metas = () => [...s.pages.values()].map((p) => p.meta);
  const live = (m: FakeMeta) => !m.deleted_at && s.spaces.has(m.space_key);
  const admin = (key: string) => st.superAdmin || s.space(key).my_level === "admin";
  const homeOf = (sp: T.DocSpace) => {
    const p = sp.home_page_id ? s.pages.get(sp.home_page_id) : undefined;
    return p && !p.meta.deleted_at ? s.summary(p.meta) : null;
  };

  s.on("GET", /^\/me$/, () => ({
    person: { ...s.me, department: "Software", team: null, title: null }, agent: null, principals: ["everyone"], super_admin: st.superAdmin, schema_version: SCHEMA_VERSION,
    ...s.personalOfMe(), counts: { unread_notifications: 0, starred: s.stars.size, spaces: s.listedSpaces().length },
    ...s.meLimits(),
  }));

  // Recents.
  s.on("GET", /^\/recent$/, (_m, _b, q) => {
    const space = q.get("space");
    const rows = q.get("edited") === "true"
      // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
      ? metas().filter((m) => st.edited.has(m.id)).sort((a, b) => b.edited_at.localeCompare(a.edited_at)).map((m) => ({ m, at: m.edited_at }))
      : s.visits.map((v) => ({ m: s.pages.get(v.id)?.meta, at: v.at })).filter((x): x is { m: FakeMeta; at: string } => !!x.m);
    const items = rows.filter(({ m }) => live(m) && (!space || m.space_key === space)).map(({ m, at }) => ({ ...s.summary(m), visited_at: at }));
    return { items, next_cursor: null };
  });

  // Spaces.
  // Another person's personal space is never listed, a super admin's list included.
  s.on("GET", /^\/spaces$/, (_m, _b, q) => {
    const all = s.listedSpaces().filter((x) => q.get("include_archived") === "true" || !x.archived_at);
    return { items: all.filter((x) => !q.get("kind") || x.kind === q.get("kind")), next_cursor: null };
  });
  s.on("POST", /^\/spaces$/, (_m, b) => {
    if (b.kind === "personal") return s.ownSpace();
    const key = String(b.key ?? "");
    if (!KEY.test(key)) throw err(400, "docs_space_key_invalid", "Use 2 to 16 characters", { key: "Use 2 to 16 characters" });
    if (s.spaces.has(key)) throw err(400, "docs_space_key_taken", "Another space uses this key", { key: "Another space uses this key" });
    const sp = s.addSpace(key, String(b.name ?? ""));
    sp.description = String(b.description ?? "");
    sp.icon = typeof b.icon === "string" && b.icon ? b.icon : null;
    sp.created_by = s.me;
    sp.home_page_id = s.addPage(key, "Overview").id;
    s.emit("space", { space_id: sp.id, space_key: key, op: "created" });
    return sp;
  });
  s.on("GET", new RegExp(`^/spaces/${keyRe}$`), (m) => {
    const sp = s.space(decodeURIComponent(m[1]!));
    return { ...sp, home_page: homeOf(sp) };
  });
  s.on("PATCH", new RegExp(`^/spaces/${keyRe}$`), (m, b) => {
    const sp = s.space(decodeURIComponent(m[1]!));
    if (!admin(sp.key)) throw err(403, "docs_level_required", "Changing a space needs admin access");
    if (typeof b.name === "string") sp.name = b.name;
    if (typeof b.description === "string") sp.description = b.description;
    if (typeof b.icon === "string") sp.icon = b.icon || null;
    if (typeof b.archived === "boolean") sp.archived_at = b.archived ? now() : null;
    sp.updated_at = now();
    return { ...sp };
  });
  s.on("DELETE", new RegExp(`^/spaces/${keyRe}$`), (m, _b, q) => {
    const key = decodeURIComponent(m[1]!);
    const sp = s.space(key);
    if (!admin(key)) throw err(403, "docs_level_required", "Deleting a space needs admin access");
    if (q.get("confirm") !== key) throw err(400, "bad_request", "confirm must equal the key");
    s.spaces.delete(key);
    return { id: sp.id, deleted_at: now() };
  });

  // Labels.
  s.on("GET", /^\/labels$/, (_m, _b, q) => {
    const counts = new Map<string, number>();
    for (const m of metas()) if (live(m)) for (const l of m.labels) counts.set(l, (counts.get(l) ?? 0) + 1);
    return labelPage(counts, q);
  });

  installSearch(s, st, metas, live);
  installTrash(s, st, metas, admin);
  installTemplates(s, st, admin);
  return st;
}

function installSearch(s: FakeDocsServer, st: ViewState, metas: () => FakeMeta[], live: (m: FakeMeta) => boolean) {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const after = (m: FakeMeta, ts: string | null) => !ts || m.edited_at >= ts;
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const inLabel = (m: FakeMeta, l: string | null) => !l || m.labels.includes(l);
  s.on("GET", /^\/search$/, (_m, _b, q) => {
    const w = (q.get("q") ?? "").trim();
    const where = q.get("in") ?? "all";
    const spaces = q.getAll("space");
    const hits = metas()
      .filter((m) => live(m) && (!spaces.length || spaces.includes(m.space_key)) && inLabel(m, q.get("label")) && after(m, q.get("updated_after")))
      .filter((m) => !q.get("author") || [(m.author ?? s.me).id, (m.author ?? s.me).email].includes(q.get("author")!))
      .map((m) => hit(s, m, w, where))
      .filter((h): h is T.SearchHit => !!h);
    const from = Number(q.get("cursor") ?? 0);
    const size = Math.min(Number(q.get("limit") ?? 50), st.searchPage);
    const items = hits.slice(from, from + size);
    return { items, next_cursor: from + size < hits.length ? String(from + size) : null };
  });
}

function hit(s: FakeDocsServer, m: FakeMeta, w: string, where: string): T.SearchHit | null {
  const body = textOf(s.pages.get(m.id)?.content as Doc).trim();
  const inTitle = where !== "body" && ranges(m.title, w).length > 0;
  const at = where !== "title" ? body.toLowerCase().indexOf(w.toLowerCase()) : -1;
  if (!inTitle && at < 0) return null;
  const start = Math.max(0, at - 30);
  const text = at >= 0 ? body.slice(start, start + 160) : body.slice(0, 160);
  const summary = s.summary(m);
  return {
    page: { ...summary, space_name: s.space(m.space_key).name }, score: inTitle ? 2 : 1, title_highlights: where === "body" ? [] : ranges(m.title, w),
    snippet: text ? { text, highlights: ranges(text, w) } : null, matched: inTitle ? "title" : "body", author: m.author ?? s.me,
  };
}

function installTrash(s: FakeDocsServer, st: ViewState, metas: () => FakeMeta[], admin: (key: string) => boolean) {
  const sub = (id: string): string[] => {
    const out = [id];
    for (let i = 0; i < out.length; i++) for (const m of metas()) if (m.parent_id === out[i]) out.push(m.id);
    return out;
  };
  s.on("GET", /^\/trash$/, (_m, _b, q) => {
    const space = q.get("space");
    if (!space && !st.superAdmin) throw err(400, "bad_request", "space is required");
    const roots = metas().filter((m) => m.deleted_at && s.spaces.has(m.space_key) && (!m.parent_id || !s.pages.get(m.parent_id)?.meta.deleted_at) && (!space || m.space_key === space));
    const items = roots.map((m) => ({ ...s.summary(m), deleted_at: m.deleted_at!, deleted_by: st.deletedBy.get(m.id) ?? s.me, descendants: sub(m.id).length - 1 }));
    return { items, next_cursor: null };
  });
  s.on("DELETE", new RegExp(`^/pages/${idRe}/forever$`), (m) => {
    const p = s.pages.get(m[1]!);
    if (!p) throw notFound();
    if (!admin(p.meta.space_key)) throw err(403, "docs_level_required", "Deleting forever needs admin access");
    if (!p.meta.deleted_at) throw err(409, "docs_not_trashed", "It isn't in the trash");
    for (const id of sub(m[1]!)) s.pages.delete(id);
    return {};
  });
}

function installTemplates(s: FakeDocsServer, st: ViewState, admin: (key: string) => boolean) {
  const find = (id: string) => {
    const t = s.templates.find((x) => x.id === id);
    if (!t) throw notFound();
    return t;
  };
  const contents = new Map<string, unknown>();
  const mayManage = (t: { space: T.SpaceRef | null }) => (t.space ? admin(t.space.key) : st.superAdmin);
  s.on("GET", /^\/templates$/, (_m, _b, q) => {
    const space = q.get("space");
    const items = s.templates.filter((t) => (!t.space || t.space.key === space) && (!q.get("category") || t.category === q.get("category")));
    return { items, next_cursor: null };
  });
  s.on("GET", new RegExp(`^/templates/${idRe}$`), (m) => ({ ...find(m[1]!), content: contents.get(m[1]!) ?? md(find(m[1]!).description) }));
  s.on("POST", /^\/templates$/, (_m, b) => {
    const space = typeof b.space_key === "string" ? s.spaceRef(b.space_key) : null;
    if (!mayManage({ space })) throw err(403, space ? "docs_level_required" : "docs_super_admin_required", "Not allowed");
    const from = typeof b.from_page_id === "string" ? notCut(s.stored(b.from_page_id)).meta : null;
    if (from && !["edit", "admin"].includes(from.my_level)) throw err(403, "docs_level_required", "Making a template from a page needs edit access to it");
    // Conservative, as the server: a page some people can't see, or another space, may be read more widely.
    const restricted = (id: string | null): boolean => !!id && (s.stored(id).meta.restricted || restricted(s.stored(id).meta.parent_id));
    const widens = from ? restricted(from.id) || from.space_key !== space?.key : undefined;
    if (b.dry_run === true) return { widens };
    if (widens && b.widen !== true) throw err(409, "docs_template_widens", "This template would let more people read the page");
    if (widens && from?.my_level !== "admin") throw err(403, "docs_level_required", "Only an admin of the page can widen who reads it");
    const t: T.Template = {
      id: fakeId(), space, slug: null, name: String(b.name ?? ""), description: String(b.description ?? ""), icon: typeof b.icon === "string" && b.icon ? b.icon : null,
      category: String(b.category || "General"), created_by: s.me, updated_at: now(),
    };
    contents.set(t.id, from ? s.stored(from.id).content : (b.content ?? md(String(b.markdown ?? ""))));
    s.templates.push(t);
    return from ? { ...t, widens } : t;
  });
  s.on("DELETE", new RegExp(`^/templates/${idRe}$`), (m) => {
    const t = find(m[1]!);
    if (!mayManage(t)) throw err(403, "docs_level_required", "Not allowed");
    s.templates.splice(s.templates.indexOf(t), 1);
    return {};
  });
  s.on("POST", new RegExp(`^/templates/${idRe}/use$`), (m, b) => {
    const t = find(m[1]!);
    const meta = s.addPage(String(b.space_key), String(b.title || t.name), (b.parent_id as string | null) ?? null);
    s.pages.get(meta.id)!.content = contents.get(t.id) ?? md(t.description);
    return s.page(meta.id);
  });
}

/** A seeded global template (the server seeds meeting-notes, decision-record, how-to…). */
export function addTemplate(s: FakeDocsServer, name: string, extra: Partial<T.Template> = {}): T.Template {
  const t: T.Template = { id: fakeId(), space: null, slug: null, name, description: `${name}, ready to fill in.`, icon: null, category: "General", created_by: s.me, updated_at: now(), ...extra };
  s.templates.push(t);
  return t;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
