// Layout addresses and overlay resolution on the client: a base layout plus overlays' ops (org → audience →
// person, then plugin contributions) gives the layout a person sees. Ops that cannot apply are skipped with a
// warning, never an error.
import type {
  Audience,
  Layout,
  LayoutNode,
  LayoutOp,
  LayoutWarning,
  OverlayInput,
  Placement,
  PluginInput,
  SetValues,
} from "./types";

export const LAYOUT_SCHEMA = "omegastar-layout/1";

export type AddressRoot = "global" | "space" | "page";

export interface Segment {
  kind: string;
  id: string;
}

export interface Address {
  root: AddressRoot;
  path: Segment[];
}

export const NODE_ID = /^[a-z0-9][a-z0-9._:/~-]{0,127}$/;
const KIND = /^[a-z][a-z0-9_-]{0,31}$/;

function decode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function parseSegment(raw: string): Segment | null {
  const at = raw.indexOf(":");
  if (at <= 0) return null;
  const kind = raw.slice(0, at);
  const id = decode(raw.slice(at + 1));
  return KIND.test(kind) && id !== null && NODE_ID.test(id) ? { kind, id } : null;
}

/** `global/nav:home`, `space:ops/nav:tasks`, `page:tasks/section:list`; null when malformed. */
export function parseAddress(text: string): Address | null {
  const [head = "", ...rest] = text.split("/");
  let addr: Address;
  if (head === "global" || head === "space" || head === "page") {
    if (head !== "global" && rest.length > 0) return null;
    addr = { root: head, path: [] };
  } else {
    const seg = parseSegment(head);
    if (!seg || (seg.kind !== "space" && seg.kind !== "page")) return null;
    addr = { root: seg.kind, path: [seg] };
  }
  for (const raw of rest) {
    const seg = parseSegment(raw);
    if (!seg) return null;
    addr.path.push(seg);
  }
  return addr;
}

export const segment = (kind: string, id: string): string => `${kind}:${encodeURIComponent(id)}`;
export const spaceAddress = (id: string): string => segment("space", id);
export const navAddress = (space: string, id: string): string => `${spaceAddress(space)}/${segment("nav", id)}`;
export const pageAddress = (id: string): string => segment("page", id);
export const sectionAddress = (page: string, id: string): string => `${pageAddress(page)}/${segment("section", id)}`;


type Level = "nav" | "space" | "page" | "section";

interface Tree {
  global: LayoutNode[];
  spaces: LayoutNode[];
  pages: Map<string, LayoutNode>;
  added: WeakSet<LayoutNode>;
  locked: WeakSet<LayoutNode>;
}

/** Where a node sits: the list holding it (pages live in a map). */
type Spot = { list: LayoutNode[]; index: number; level: Level } | { page: string };
type Holder = { list: LayoutNode[]; level: Level } | { pages: true };
const PAGES: Holder = { pages: true };
type Warn = { warn: string };

const clone = <T>(v: T): T => structuredClone(v);

function kidsKey(level: Level): "nav" | "sections" | "children" | null {
  if (level === "space") return "nav";
  if (level === "page") return "sections";
  if (level === "section") return "children";
  return null;
}

const kidLevel = (level: Level): Level | null =>
  level === "space" ? "nav" : level === "page" || level === "section" ? "section" : null;

const kindOf = (level: Level, n: LayoutNode): string => (level === "section" ? (n.kind ?? "section") : level);

function kids(n: LayoutNode, level: Level): LayoutNode[] | null {
  const key = kidsKey(level);
  if (!key) return null;
  n[key] ??= [];
  return n[key];
}

function rootHolder(t: Tree, a: Address): Holder {
  if (a.root === "page") return PAGES;
  return a.root === "global" ? { list: t.global, level: "nav" } : { list: t.spaces, level: "space" };
}

function locate(t: Tree, h: Holder, seg: Segment): Spot | Warn {
  if ("pages" in h) {
    const page = t.pages.get(seg.id);
    if (!page) return { warn: "missing" };
    return seg.kind === "page" ? { page: seg.id } : { warn: "kind" };
  }
  const index = h.list.findIndex((n) => n.id === seg.id);
  const node = h.list[index];
  if (!node) return { warn: "missing" };
  return kindOf(h.level, node) === seg.kind ? { list: h.list, index, level: h.level } : { warn: "kind" };
}

function nodeOf(t: Tree, s: Spot): LayoutNode | undefined {
  return "page" in s ? t.pages.get(s.page) : s.list[s.index];
}

function inner(t: Tree, s: Spot): Holder | Warn {
  const level: Level = "page" in s ? "page" : s.level;
  const node = nodeOf(t, s);
  const below = kidLevel(level);
  const list = node ? kids(node, level) : null;
  return list && below ? { list, level: below } : { warn: "kind" };
}

function find(t: Tree, a: Address): Spot | Warn {
  let h: Holder | Warn = rootHolder(t, a);
  let spot: Spot | Warn = { warn: "missing" };
  for (const [i, seg] of a.path.entries()) {
    if (i > 0 && !("warn" in spot)) h = inner(t, spot);
    if ("warn" in h) return h;
    spot = locate(t, h, seg);
    if ("warn" in spot) return spot;
  }
  return spot;
}

function holderAt(t: Tree, text: string): Holder | Warn {
  const a = parseAddress(text);
  if (!a) return { warn: "invalid_op" };
  if (a.path.length === 0) return rootHolder(t, a);
  const s = find(t, a);
  if ("warn" in s) return { warn: s.warn === "kind" ? "kind_mismatch" : "parent_missing" };
  // A nav entry holds nothing, so nothing can go under it.
  const h = inner(t, s);
  return "warn" in h ? { warn: "kind_mismatch" } : h;
}

function nodeAt(t: Tree, text: string): Spot | Warn {
  const a = parseAddress(text);
  if (!a || a.path.length === 0) return { warn: "invalid_op" };
  const s = find(t, a);
  if ("warn" in s) return { warn: s.warn === "kind" ? "kind_mismatch" : "target_missing" };
  return s;
}

/** Puts `node` into `list` at `p`; true when its anchor was missing (then it went last). */
function put(list: LayoutNode[], node: LayoutNode, p: Placement): boolean {
  const at = (id: string) => list.findIndex((n) => n.id === id);
  let index = list.length;
  let missing = false;
  if (p.before !== undefined) {
    const i = at(p.before);
    if (i < 0) missing = true;
    else index = i;
  } else if (p.after !== undefined) {
    const i = at(p.after);
    if (i < 0) missing = true;
    else index = i + 1;
  } else if (p.index !== undefined) {
    index = Math.min(Math.max(Math.trunc(p.index), 0), list.length);
  }
  list.splice(index, 0, node);
  return missing;
}

const placementOf = (op: Placement): Placement => {
  const p: Placement = {};
  if (op.before !== undefined) p.before = op.before;
  if (op.after !== undefined) p.after = op.after;
  if (op.index !== undefined) p.index = op.index;
  return p;
};

const hasPlacement = (p: Placement) => p.before !== undefined || p.after !== undefined || p.index !== undefined;

function mergeProps(into: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out = { ...into };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else if (isObj(v) && isObj(out[k])) out[k] = mergeProps(out[k] as Record<string, unknown>, v);
    else out[k] = clone(v);
  }
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function applySet(node: LayoutNode, values: SetValues) {
  for (const key of ["title", "label", "icon", "description"] as const) {
    const v = values[key];
    if (v !== undefined) node[key] = v;
  }
  if (values.params !== undefined) node.params = clone(values.params);
  if (values.props !== undefined) node.props = mergeProps(node.props ?? {}, values.props);
}

interface Layer {
  person: boolean;
  locked: boolean;
}

/** A person's `show` cannot undo what a locked overlay hid, on the node or any node above it. */
function lockedAbove(t: Tree, target: string): boolean {
  const a = parseAddress(target);
  if (!a) return false;
  for (let k = a.path.length; k > 0; k--) {
    const s = find(t, { root: a.root, path: a.path.slice(0, k) });
    const n = "warn" in s ? undefined : nodeOf(t, s);
    if (n?.hidden && t.locked.has(n)) return true;
  }
  return false;
}

function setHidden(t: Tree, layer: Layer, target: string, hidden: boolean): string | null {
  const s = nodeAt(t, target);
  if ("warn" in s) return s.warn;
  const n = nodeOf(t, s);
  if (!n) return "target_missing";
  if (layer.person && !hidden && lockedAbove(t, target)) return "locked";
  n.hidden = hidden;
  if (!layer.person && layer.locked && hidden) t.locked.add(n);
  else if (!hidden) t.locked.delete(n);
  return null;
}

function levelAt(h: Holder): Level {
  return "pages" in h ? "page" : h.level;
}

function adopt(t: Tree, n: LayoutNode, level: Level) {
  t.added.add(n);
  const key = kidsKey(level);
  const below = kidLevel(level);
  if (key && below) for (const k of n[key] ?? []) adopt(t, k, below);
}

function applyAdd(t: Tree, op: Extract<LayoutOp, { op: "add" }>): string | null {
  if (!NODE_ID.test(op.node.id)) return "invalid_op";
  const h = holderAt(t, op.parent);
  if ("warn" in h) return h.warn;
  const level = levelAt(h);
  if ("pages" in h) {
    const existing = t.pages.get(op.node.id);
    if (existing) applySet(existing, op.node);
    else {
      const page = clone(op.node);
      adopt(t, page, "page");
      t.pages.set(page.id, page);
    }
    return null;
  }
  const p = placementOf(op);
  const at = h.list.findIndex((n) => n.id === op.node.id);
  const existing = h.list[at];
  if (existing) {
    applySet(existing, op.node);
    if (!hasPlacement(p)) return null;
    h.list.splice(at, 1);
    return put(h.list, existing, p) ? "anchor_missing" : null;
  }
  const node = clone(op.node);
  if (level === "section") node.kind ??= "section";
  adopt(t, node, level);
  return put(h.list, node, p) ? "anchor_missing" : null;
}

/** Whether `list` holds the children of `n`, or of a node below it. */
function holds(n: LayoutNode, level: Level, list: LayoutNode[]): boolean {
  const key = kidsKey(level);
  const below = kidLevel(level);
  const own = key ? n[key] : undefined;
  if (!own || !below) return false;
  return own === list || own.some((k) => holds(k, below, list));
}

function applyMove(t: Tree, op: Extract<LayoutOp, { op: "move" }>): string | null {
  const s = nodeAt(t, op.target);
  if ("warn" in s) return s.warn;
  if ("page" in s) return "kind_mismatch";
  const node = s.list[s.index];
  if (!node) return "target_missing";
  let dest: Holder | Warn = { list: s.list, level: s.level };
  if (op.parent !== undefined) dest = holderAt(t, op.parent);
  if ("warn" in dest) return dest.warn;
  if ("pages" in dest || dest.level !== s.level) return "kind_mismatch";
  // A node cannot go inside itself.
  if (holds(node, s.level, dest.list)) return "invalid_op";
  if (dest.list !== s.list && dest.list.some((n) => n.id === node.id)) return "id_conflict";
  s.list.splice(s.index, 1);
  return put(dest.list, node, placementOf(op)) ? "anchor_missing" : null;
}

function applyRemove(t: Tree, layer: Layer, target: string): string | null {
  const s = nodeAt(t, target);
  if ("warn" in s) return s.warn;
  const n = nodeOf(t, s);
  if (!n) return "target_missing";
  if (!t.added.has(n)) return setHidden(t, layer, target, true);
  if ("page" in s) t.pages.delete(s.page);
  else s.list.splice(s.index, 1);
  return null;
}

function apply(t: Tree, layer: Layer, op: LayoutOp): string | null {
  switch (op.op) {
    case "hide":
      return setHidden(t, layer, op.target, true);
    case "show":
      return setHidden(t, layer, op.target, false);
    case "set": {
      const s = nodeAt(t, op.target);
      if ("warn" in s) return s.warn;
      const n = nodeOf(t, s);
      if (n) applySet(n, op.values);
      return null;
    }
    case "move":
      return applyMove(t, op);
    case "add":
      return applyAdd(t, op);
    case "remove":
      return applyRemove(t, layer, op.target);
    default:
      return "invalid_op";
  }
}

const opTarget = (op: LayoutOp): string => (op.op === "add" ? op.parent : op.target);

/** One overlay's ops in resolution order. */
export interface ResolveOverlay {
  overlay: string;
  ops: LayoutOp[];
  person?: boolean;
  locked?: boolean;
}

export function emptyLayout(base = "empty"): Layout {
  return { schema: LAYOUT_SCHEMA, revision: "", base, global: [], spaces: [], pages: {}, warnings: [] };
}

/** Applies every overlay's ops to a copy of `base`, in order; `base` is left alone. */
export function resolve(base: Layout, overlays: readonly ResolveOverlay[]): Layout {
  const t: Tree = {
    global: clone(base.global),
    spaces: clone(base.spaces),
    pages: new Map(Object.entries(clone(base.pages))),
    added: new WeakSet(),
    locked: new WeakSet(),
  };
  const warnings: LayoutWarning[] = [];
  for (const o of overlays) {
    const layer: Layer = { person: o.person === true, locked: o.locked === true && o.person !== true };
    for (const [i, op] of o.ops.entries()) {
      const code = apply(t, layer, op);
      if (code) warnings.push({ overlay: o.overlay, op: i, code, target: opTarget(op) });
    }
  }
  const lock = (nodes: LayoutNode[] | undefined, level: Level) => {
    const below = kidLevel(level);
    for (const n of nodes ?? []) {
      if (n.hidden && t.locked.has(n)) n.locked = true;
      const key = kidsKey(level);
      if (key && below) lock(n[key], below);
    }
  };
  lock(t.spaces, "space");
  lock(t.global, "nav");
  const pages = Object.fromEntries([...t.pages.entries()].toSorted(([a], [b]) => a.localeCompare(b)));
  for (const p of Object.values(pages)) {
    if (p.hidden && t.locked.has(p)) p.locked = true;
    lock(p.sections, "section");
  }
  return { ...base, global: t.global, spaces: t.spaces, pages, warnings: [...base.warnings, ...warnings] };
}

/** The overlays of `GET /platform/layout` as resolution input. */
export const inputOverlays = (overlays: readonly OverlayInput[]): ResolveOverlay[] =>
  overlays.map((o) => ({ overlay: o.slug, ops: o.ops, person: o.scope === "person", locked: o.locked }));

/** A plugin page's id: `plugin:<plugin-id>/<page>`. */
export const pluginPageId = (plugin: string, page: string): string => `plugin:${plugin}/${page}`;

/** The address of the space a plugin's nav entry goes in, escaped as the server does: only `:` and `/`. */
const pluginSpace = (id: string): string => `space:${id.replaceAll(":", "%3A").replaceAll("/", "%2F")}`;

/** A plugin's contributions as ops: its spaces, pages and nav entries. Icons are kept as sent, even empty. */
export function pluginOps(p: PluginInput): LayoutOp[] {
  const ops: LayoutOp[] = [];
  const c = p.contributes;
  for (const s of c.spaces ?? []) {
    const node: LayoutNode = { id: s.id, title: s.name, home: pluginPageId(p.id, s.home), plugin: p.id, nav: [] };
    if (typeof s.icon === "string") node.icon = s.icon;
    ops.push(s.index === undefined ? { op: "add", parent: "space", node } : { op: "add", parent: "space", node, index: s.index });
  }
  for (const page of c.pages ?? []) {
    const node: LayoutNode = {
      id: pluginPageId(p.id, page.id),
      title: page.title,
      source: "plugin",
      plugin: p.id,
      // Every leading `./` goes, as the server trims them.
      component: pluginPageId(p.id, page.component.replace(/^(?:\.\/)+/, "")),
    };
    if (typeof page.icon === "string") node.icon = page.icon;
    ops.push({ op: "add", parent: "page", node });
  }
  for (const n of c.nav ?? []) {
    const node: LayoutNode = { id: `${p.id}.${n.page}`, label: n.label ?? n.page, page: pluginPageId(p.id, n.page) };
    if (typeof n.icon === "string") node.icon = n.icon;
    const op: LayoutOp = { op: "add", parent: pluginSpace(n.space), node };
    ops.push(n.index === undefined ? op : { ...op, index: n.index });
  }
  return ops;
}

/** Plugins the caller has not dismissed, as overlays after every layout overlay. */
export const pluginOverlays = (plugins: readonly PluginInput[]): ResolveOverlay[] =>
  plugins.filter((p) => p.status !== "dismissed").map((p) => ({ overlay: `plugin:${p.id}`, ops: pluginOps(p) }));


export interface Who {
  email: string;
  roles: readonly string[];
  groups: readonly string[];
}

/** Only ASCII letters fold, as the server compares names. */
const fold = (text: string): string => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Whether `name` is in `list`, ignoring surrounding whitespace and ASCII case. */
const listed = (list: readonly string[], name: string): boolean => {
  const wanted = fold(name.trim());
  return list.some((item) => fold(item.trim()) === wanted);
};

/** Whether the audience's group `entry` names `path` (`/teams/design`): the whole path or its last part. */
function namesGroup(entry: string, path: string): boolean {
  const wanted = fold(entry.trim().replace(/^\/+/, ""));
  const full = fold(path.replace(/^\/+/, ""));
  return wanted === full || wanted === full.slice(full.lastIndexOf("/") + 1);
}

/**
 * Does `aud` reach `who`? The server's rule: everyone, a listed email, a role or a group (`who.groups` are full
 * paths). Admins see everything they manage, but audiences themselves never special-case them.
 */
export function audienceMatches(aud: Audience, who: Who): boolean {
  return (
    aud.everyone ||
    listed(aud.people, who.email) ||
    who.roles.some((role) => listed(aud.roles, role)) ||
    who.groups.some((path) => aud.groups.some((entry) => namesGroup(entry, path)))
  );
}

/** A short line naming who an audience reaches. */
export function describeAudience(aud: Audience): string {
  if (aud.everyone) return "Everyone";
  const parts = [
    ...aud.roles.map((r) => `role ${r}`),
    ...aud.groups.map((g) => `group ${g}`),
    ...aud.people,
  ];
  return parts.length > 0 ? parts.join(", ") : "Nobody yet";
}
