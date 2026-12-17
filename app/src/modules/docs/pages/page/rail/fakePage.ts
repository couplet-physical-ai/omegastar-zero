// The fake server's routes for a page's chrome (tests only): versions and their diff and restore, labels,
// attachments, backlinks, access with custom grants, copy and export. Install with installPageRoutes(server).

import { ConnectError } from "../../../host/connect";
import type { FakeDocsServer } from "../../../data/fake";
import { atLeast } from "../../../data/types";
import type * as T from "../../../data/types";
import { labelPage } from "../../../data/fakeLabels";

const ID = "([0-9a-f-]{36})";
const re = (s: string) => new RegExp(`^${s}$`);
const now = () => new Date().toISOString();
const LABEL = /^[^\s,]{1,64}$/;

const denied = () => new ConnectError({ status: 403, code: "docs_level_required", message: "You need edit access for that", hint: "Ask the page's owner." });
const notFound = () => new ConnectError({ status: 404, code: "not_found", message: "Not found", hint: "" });
const badLabel = () => new ConnectError({ status: 400, code: "docs_label_invalid", message: "Labels are one word, up to 64 characters", hint: "Drop spaces and commas." });

type Block = { type: string; attrs?: { blockId?: string; level?: number }; content?: Block[]; text?: string };

const textOf = (n: Block): string => (typeof n.text === "string" ? n.text : (n.content ?? []).map(textOf).join(""));
const blocksOf = (doc: unknown): Block[] => ((doc as { content?: Block[] } | null)?.content ?? []);

/** A block diff by blockId (what docs-server's diff answers, minus moves): common prefix and suffix kept as "=". */
export function fakeDiff(before: unknown, after: unknown): T.BlockChange[] {
  const a = new Map(blocksOf(before).map((b) => [b.attrs?.blockId ?? "", b]));
  const b = new Map(blocksOf(after).map((x) => [x.attrs?.blockId ?? "", x]));
  const out: T.BlockChange[] = [];
  for (const [id, x] of b) {
    const old = a.get(id);
    if (!old) out.push({ kind: "added", block_id: id, after: x });
    else if (textOf(old) !== textOf(x)) out.push({ kind: "changed", block_id: id, before: old, after: x, text: runs(textOf(old), textOf(x)) });
  }
  for (const [id, x] of a) if (!b.has(id)) out.push({ kind: "removed", block_id: id, before: x });
  return out;
}

function runs(was: string, is: string): ["=" | "+" | "-", string][] {
  let p = 0;
  while (p < was.length && p < is.length && was[p] === is[p]) p++;
  let s = 0;
  while (s < was.length - p && s < is.length - p && was[was.length - 1 - s] === is[is.length - 1 - s]) s++;
  const out: ["=" | "+" | "-", string][] = [];
  if (p) out.push(["=", was.slice(0, p)]);
  if (was.length - p - s > 0) out.push(["-", was.slice(p, was.length - s)]);
  if (is.length - p - s > 0) out.push(["+", is.slice(p, is.length - s)]);
  if (s) out.push(["=", was.slice(was.length - s)]);
  return out;
}

function markdown(title: string, doc: unknown): string {
  const lines = blocksOf(doc).map((b) => (b.type === "heading" ? `${"#".repeat(Number(b.attrs?.level ?? 1))} ${textOf(b)}` : textOf(b)));
  return `# ${title}\n\n${lines.join("\n\n")}\n`;
}

function html(title: string, doc: unknown): string {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const body = blocksOf(doc).map((b) => (b.type === "heading" ? `<h${b.attrs?.level ?? 1}>${esc(textOf(b))}</h${b.attrs?.level ?? 1}>` : `<p>${esc(textOf(b))}</p>`));
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title></head><body><h1>${esc(title)}</h1>${body.join("")}</body></html>`;
}

export interface PageFixtures {
  versions: Map<string, T.VersionFull[]>;
  attachments: Map<string, T.Attachment[]>;
  backlinks: Map<string, string[]>;
  access: Map<string, Pick<T.PageAccess, "restricted" | "grants"> & { inherits?: string | null }>;
  /** A version of the page as it is now (kind auto unless given). */
  addVersion(pageId: string, extra?: Partial<T.Version>): T.VersionFull;
  /** Restores answer 202 `stored: false` (live, not stored yet). */
  storeLater?: boolean;
}

/** Adds the routes; returns the fixtures the tests fill. */
/** A page over the read limits refuses every write made from its read (API.md §15: 409 docs_page_cut). */
export function notCut<P extends { meta: { cut?: boolean } }>(p: P): P {
  if (p.meta.cut) throw new ConnectError({ status: 409, code: "docs_page_cut", message: "The page's read was cut at the read limits", hint: "" });
  return p;
}

export function installPageRoutes(s: FakeDocsServer): PageFixtures {
  const fx: PageFixtures = {
    versions: new Map(),
    attachments: new Map(),
    backlinks: new Map(),
    access: new Map(),
    addVersion(pageId, extra = {}) {
      const p = s.stored(pageId);
      const list = fx.versions.get(pageId) ?? [];
      const v: T.VersionFull = {
        number: (list[0]?.number ?? 0) + 1, kind: "auto", label: null, title: p.meta.title, author: s.me, agent: null, contributors: [s.me], restored_from: null,
        content_rev: 1, created_at: now(), format: "json", content: structuredClone(p.content), ...extra,
      };
      fx.versions.set(pageId, [v, ...list]);
      return v;
    },
  };
  const editable = (id: string) => {
    const p = s.stored(id);
    if (!atLeast(p.meta.my_level, "edit")) throw denied();
    return p;
  };
  versionRoutes(s, fx, editable);
  labelRoutes(s, editable);
  fileRoutes(s, fx, editable);
  linkRoutes(s, fx);
  copyRoutes(s);
  return fx;
}

type Editable = (id: string) => ReturnType<FakeDocsServer["stored"]>;

function versionRoutes(s: FakeDocsServer, fx: PageFixtures, editable: Editable) {
  const find = (id: string, n: string) => {
    const v = (fx.versions.get(id) ?? []).find((x) => x.number === Number(n));
    if (!v) throw notFound();
    return v;
  };
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
  const meta = ({ format: _f, content: _c, ...v }: T.VersionFull): T.Version => v;
  s.on("GET", re(`/pages/${ID}/versions`), (m, _b, q) => {
    s.stored(m[1]!);
    const limit = Number(q.get("limit") ?? 50);
    const after = q.get("cursor") ? Number(q.get("cursor")) : Infinity;
    const all = (fx.versions.get(m[1]!) ?? []).filter((v) => v.number < after);
    const items = all.slice(0, limit).map(meta);
    return { items, next_cursor: all.length > limit ? String(items.at(-1)!.number) : null };
  });
  s.on("POST", re(`/pages/${ID}/versions`), (m, b) => (notCut(editable(m[1]!)), meta(fx.addVersion(m[1]!, { kind: "named", label: String(b.label ?? "") }))));
  s.on("GET", re(`/pages/${ID}/versions/(\\d+)`), (m) => find(m[1]!, m[2]!));
  s.on("DELETE", re(`/pages/${ID}/versions/(\\d+)/label`), (m) => {
    editable(m[1]!);
    const v = find(m[1]!, m[2]!);
    v.label = null;
    return meta(v);
  });
  s.on("GET", re(`/pages/${ID}/versions/(\\d+)/diff`), (m) => {
    const v = find(m[1]!, m[2]!);
    const p = s.stored(m[1]!);
    return { from: v.number, to: "head", changes: fakeDiff(v.content, p.content), title_changed: v.title !== p.meta.title };
  });
  // Stored state: answers once everything applied is stored; a restore held by `fx.storeLater` isn't yet.
  s.on("GET", re(`/pages/${ID}/state`), () => {
    // Retry-After 5 s in the API; a quarter second here, so the one silent repeat stays quick.
    if (fx.storeLater) throw new ConnectError({ status: 503, code: "room_store_slow", message: "Not stored within 10 s", hint: "", body: { error: { code: "room_store_slow", retry_after_s: 0.25 } } });
    return { update: "" };
  });
  s.on("POST", re(`/pages/${ID}/versions/(\\d+)/restore`), (m) => {
    const p = notCut(editable(m[1]!));
    const v = find(m[1]!, m[2]!);
    const snap = fx.addVersion(m[1]!, { kind: "restore", restored_from: v.number });
    p.content = structuredClone(v.content);
    // Candidate A (§15): a 200 says stored; with `fx.storeLater` it is a 202: live, stored later, content_rev null.
    if (fx.storeLater) return { content_rev: null, version: snap.number, stored: false };
    s.emit("page", { page_id: m[1], op: "content", content_rev: 2 });
    return { content_rev: 2, version: snap.number, stored: true };
  });
}

function labelRoutes(s: FakeDocsServer, editable: Editable) {
  const set = (id: string, names: string[]) => {
    const clean = names.map((n) => n.trim().toLowerCase());
    if (clean.some((n) => !LABEL.test(n))) throw badLabel();
    const p = editable(id);
    p.meta.labels = [...new Set(clean)];
    return { labels: p.meta.labels };
  };
  s.on("GET", /^\/labels$/, (_m, _b, q) => {
    const counts = new Map<string, number>();
    for (const p of s.pages.values()) if (!p.meta.deleted_at) for (const l of p.meta.labels) counts.set(l, (counts.get(l) ?? 0) + 1);
    return labelPage(counts, q);
  });
  s.on("PUT", re(`/pages/${ID}/labels`), (m, b) => set(m[1]!, (b.labels as string[]) ?? []));
  s.on("POST", re(`/pages/${ID}/labels`), (m, b) => set(m[1]!, [...s.stored(m[1]!).meta.labels, String(b.name ?? "")]));
  s.on("DELETE", re(`/pages/${ID}/labels/([^/]+)`), (m) => set(m[1]!, s.stored(m[1]!).meta.labels.filter((l) => l !== decodeURIComponent(m[2]!))));
}

function fileRoutes(s: FakeDocsServer, fx: PageFixtures, editable: Editable) {
  const upload = s.upload.bind(s);
  s.upload = async (page, bytes, meta) => {
    editable(page);
    const a = await upload(page, bytes, meta);
    fx.attachments.set(page, [a, ...(fx.attachments.get(page) ?? [])]);
    return a;
  };
  s.on("GET", re(`/pages/${ID}/attachments`), (m) => (s.stored(m[1]!), { items: fx.attachments.get(m[1]!) ?? [], next_cursor: null }));
  s.on("DELETE", re(`/attachments/${ID}`), (m) => {
    for (const [page, list] of fx.attachments) {
      if (!list.some((a) => a.id === m[1])) continue;
      editable(page);
      fx.attachments.set(page, list.filter((a) => a.id !== m[1]));
      return {};
    }
    throw notFound();
  });
}

function linkRoutes(s: FakeDocsServer, fx: PageFixtures) {
  s.on("GET", re(`/pages/${ID}/backlinks`), (m) => {
    s.stored(m[1]!);
    const from = (fx.backlinks.get(m[1]!) ?? []).map((id) => s.pages.get(id)).filter((p) => p && !p.meta.deleted_at);
    return { items: from.map((p) => s.summary(p!.meta)), next_cursor: null };
  });
  s.on("GET", re(`/pages/${ID}/access`), (m) => {
    const p = s.stored(m[1]!).meta;
    const own = fx.access.get(m[1]!);
    const by = own?.inherits ? s.pages.get(own.inherits)?.meta : null;
    const grants: T.Grant[] = own?.grants ?? [{ principal: "everyone", kind: "everyone", label: "Everyone in your organization", level: "view" }];
    return {
      restricted: own?.restricted ?? p.restricted, grants, space_admins: [], my_level: p.my_level, can_manage: p.my_level === "admin",
      inherits_from: { kind: by ? "page" : "space", page: by ? { id: by.id, title: by.title, icon: by.icon, space_key: by.space_key } : null, space: s.spaceRef(p.space_key) },
    };
  });
  s.on("GET", re(`/pages/${ID}/export`), (m, _b, q) => {
    const p = s.stored(m[1]!);
    const f = q.get("format");
    return f === "markdown" ? markdown(p.meta.title, p.content) : html(p.meta.title, p.content);
  });
}

function copyRoutes(s: FakeDocsServer) {
  const copyTree = (from: string, space: string, parent: string | null, title: string, b: Record<string, unknown>): T.PageSummary => {
    const src = s.stored(from);
    const made = s.addPage(space, title, parent, { icon: src.meta.icon, width: src.meta.width, labels: b.include_labels === false ? [] : [...src.meta.labels] });
    s.stored(made.id).content = structuredClone(src.content);
    if (b.include_children) {
      // oxlint-disable-next-line unicorn/no-array-sort -- sorts an array this code owns, as in the Folio source
      const kids = [...s.pages.values()].filter((p) => p.meta.parent_id === from && !p.meta.deleted_at).sort((x, y) => (x.meta.position < y.meta.position ? -1 : 1));
      for (const k of kids) copyTree(k.meta.id, space, made.id, k.meta.title, b);
    }
    return s.summary(made);
  };
  s.on("POST", re(`/pages/${ID}/copy`), (m, b) => {
    const src = notCut(s.stored(m[1]!)).meta;
    const key = String(b.space_key ?? src.space_key);
    const space = s.space(key);
    if (!atLeast(space.my_level, "edit")) throw denied();
    // As docs-server: a copy of a restricted page lands under the destination's access, which may be wider.
    const restricted = (id: string | null): boolean => !!id && (s.stored(id).meta.restricted || restricted(s.stored(id).meta.parent_id));
    if (b.dry_run === true) return { widens: restricted(m[1]!) };
    if (restricted(m[1]!) && b.widen !== true) throw new ConnectError({ status: 409, code: "docs_copy_widens", message: "The copy would let more people read it", hint: "" });
    if (restricted(m[1]!) && src.my_level !== "admin") throw denied();
    const out = copyTree(m[1]!, key, (b.parent_id as string | null) ?? null, String(b.title ?? `Copy of ${src.title}`), b);
    s.emit("tree", { space_id: space.id, space_key: key, page_id: out.id, op: "created", tree_rev: 9 });
    return out;
  });
}

// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
