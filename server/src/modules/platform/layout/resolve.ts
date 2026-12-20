// Rust's `Result<T, Miss>` and `Result<T, &'static str>` map to a small `Result<T, E>` union.
// Each step keeps Rust's control flow. `resolve` never throws; failed ops become warnings.

import type { PluginInput } from "../plugins/model.ts";
import {
  MARK,
  cloneLayoutNode,
  cloneValue,
  getOwn,
  isJsonObject,
  layoutNode,
  layoutOpAddress,
  markOf,
  placementOf,
  setOwn,
  setValuesFrom,
} from "./model.ts";
import type { Layout, LayoutNode, LayoutOp, LayoutWarning, Placement, SetValues } from "./model.ts";

type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

function ok<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

function err<E>(error: E): { ok: false; error: E } {
  return { ok: false, error };
}

/** One overlay's ops in resolution order. A person overlay cannot show what a locked overlay hid. */
export interface Layer {
  overlay: string;
  ops: LayoutOp[];
  person: boolean;
  locked: boolean;
}

type Root = "global" | "space" | "page";

/** One `kind:id` segment of an address. */
export interface Segment {
  kind: string;
  id: string;
}

/** A parsed address: its root list, then the segments below it. */
export interface Address {
  root: Root;
  path: Segment[];
}

function isAsciiLower(c: string): boolean {
  return c >= "a" && c <= "z";
}

function isAsciiDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

/** UTF-8 byte length (Rust's `str::len`). */
function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** `^[a-z0-9][a-z0-9._:/~-]{0,127}$`: a node id. */
export function isNodeId(id: string): boolean {
  const chars = [...id];
  const first = chars[0];
  return (
    first !== undefined &&
    (isAsciiLower(first) || isAsciiDigit(first)) &&
    byteLength(id) <= 128 &&
    chars.slice(1).every((c) => isAsciiLower(c) || isAsciiDigit(c) || "._:/~-".includes(c))
  );
}

function isKind(kind: string): boolean {
  const chars = [...kind];
  const first = chars[0];
  return (
    first !== undefined &&
    isAsciiLower(first) &&
    byteLength(kind) <= 32 &&
    chars.slice(1).every((c) => isAsciiLower(c) || isAsciiDigit(c) || c === "_" || c === "-")
  );
}

/** `%XX` escapes decoded; `null` when malformed (a `%` without two hex digits) or not UTF-8. */
export function percentDecode(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

function parseSegment(raw: string): Segment | null {
  const colon = raw.indexOf(":");
  if (colon < 0) return null;
  const kind = raw.slice(0, colon);
  const id = percentDecode(raw.slice(colon + 1));
  if (id === null) return null;
  return isKind(kind) && isNodeId(id) ? { kind, id } : null;
}

/** `global/nav:home`, `space:ops/nav:tasks`, `page:tasks/section:list`, or a bare `global`, `space`, `page`. */
export function parseAddress(text: string): Address | null {
  const [head = "", ...rest] = text.split("/");
  let address: Address;
  if (head === "global") {
    address = { root: "global", path: [] };
  } else if ((head === "space" || head === "page") && rest.length > 0) {
    return null;
  } else if (head === "space") {
    address = { root: "space", path: [] };
  } else if (head === "page") {
    address = { root: "page", path: [] };
  } else {
    const segment = parseSegment(head);
    if (segment === null) return null;
    let root: Root;
    if (segment.kind === "space") root = "space";
    else if (segment.kind === "page") root = "page";
    else return null;
    address = { root, path: [segment] };
  }
  for (const raw of rest) {
    const segment = parseSegment(raw);
    if (segment === null) return null;
    address.path.push(segment);
  }
  return address;
}

type Level = "nav" | "space" | "page" | "section";

function below(level: Level): Level | null {
  switch (level) {
    case "space":
      return "nav";
    case "page":
    case "section":
      return "section";
    case "nav":
      return null;
  }
}

function kindOf(level: Level, node: LayoutNode): string {
  return level === "section" ? (node.kind ?? "section") : level;
}

function kids(node: LayoutNode, level: Level): LayoutNode[] | null {
  switch (level) {
    case "space":
      return node.nav;
    case "page":
      return node.sections;
    case "section":
      return node.children;
    case "nav":
      return null;
  }
}

/** Where a list sits: under the global nav, the spaces, or a page's sections, then down `path`. */
type Base = { t: "global" } | { t: "spaces" } | { t: "page"; id: string };

interface List {
  base: Base;
  path: number[];
  level: Level;
}

type Holder = { t: "list"; list: List } | { t: "pages" };

type Spot = { t: "item"; list: List; index: number } | { t: "page"; id: string };

type Miss = "missing" | "kind";

function missCode(miss: Miss, missing: string): string {
  return miss === "missing" ? missing : "kind_mismatch";
}

function sameBase(a: Base, b: Base): boolean {
  if (a.t === "page" && b.t === "page") return a.id === b.id;
  return a.t === b.t;
}

function sameList(a: List, b: List): boolean {
  return (
    sameBase(a.base, b.base) &&
    a.level === b.level &&
    a.path.length === b.path.length &&
    a.path.every((v, i) => v === b.path[i])
  );
}

function startsWith(path: number[], prefix: number[]): boolean {
  return prefix.length <= path.length && prefix.every((v, i) => v === path[i]);
}

function cloneList(list: List): List {
  return { base: list.base, path: [...list.path], level: list.level };
}

class Tree {
  global: LayoutNode[] = [];
  spaces: LayoutNode[] = [];
  pages: Record<string, LayoutNode> = {};

  listMut(list: List): LayoutNode[] | null {
    let nodes: LayoutNode[];
    let level: Level;
    switch (list.base.t) {
      case "global":
        nodes = this.global;
        level = "nav";
        break;
      case "spaces":
        nodes = this.spaces;
        level = "space";
        break;
      case "page": {
        const page = getOwn(this.pages, list.base.id);
        if (page === undefined) return null;
        nodes = page.sections;
        level = "section";
        break;
      }
    }
    for (const i of list.path) {
      const node = nodes[i];
      if (node === undefined) return null;
      const next = kids(node, level);
      if (next === null) return null;
      nodes = next;
      const lower = below(level);
      if (lower === null) return null;
      level = lower;
    }
    return nodes;
  }

  nodeMut(spot: Spot): LayoutNode | null {
    if (spot.t === "page") return getOwn(this.pages, spot.id) ?? null;
    return this.listMut(spot.list)?.[spot.index] ?? null;
  }

  locate(holder: Holder, segment: Segment): Result<Spot, Miss> {
    if (holder.t === "pages") {
      if (getOwn(this.pages, segment.id) === undefined) return err("missing");
      return segment.kind === "page" ? ok({ t: "page", id: segment.id }) : err("kind");
    }
    const list = cloneList(holder.list);
    const nodes = this.listMut(list);
    if (nodes === null) return err("missing");
    const index = nodes.findIndex((n) => n.id === segment.id);
    const node = nodes[index];
    if (node === undefined) return err("missing");
    return kindOf(list.level, node) === segment.kind ? ok({ t: "item", list, index }) : err("kind");
  }

  find(address: Address): Result<Spot, Miss> {
    const [first, ...rest] = address.path;
    if (first === undefined) return err("missing");
    let spot = this.locate(rootHolder(address.root), first);
    if (!spot.ok) return spot;
    for (const segment of rest) {
      const holder = inner(spot.value);
      if (!holder.ok) return holder;
      spot = this.locate(holder.value, segment);
      if (!spot.ok) return spot;
    }
    return spot;
  }

  holderAt(text: string): Result<Holder, string> {
    const address = parseAddress(text);
    if (address === null) return err("invalid_op");
    if (address.path.length === 0) return ok(rootHolder(address.root));
    const spot = this.find(address);
    if (!spot.ok) return err(missCode(spot.error, "parent_missing"));
    const holder = inner(spot.value);
    return holder.ok ? holder : err(missCode(holder.error, "parent_missing"));
  }

  nodeAt(text: string): Result<Spot, string> {
    const address = parseAddress(text);
    if (address === null || address.path.length === 0) return err("invalid_op");
    const spot = this.find(address);
    return spot.ok ? spot : err(missCode(spot.error, "target_missing"));
  }

  /** Whether the node at `text`, or a node above it, is hidden by a locked overlay. */
  lockedAbove(text: string): boolean {
    const address = parseAddress(text);
    if (address === null) return false;
    for (let k = address.path.length; k >= 1; k--) {
      const prefix: Address = { root: address.root, path: address.path.slice(0, k) };
      const spot = this.find(prefix);
      if (!spot.ok) continue;
      const node = this.nodeMut(spot.value);
      if (node !== null && node.hidden && markOf(node).lockedHide) return true;
    }
    return false;
  }
}

function rootHolder(r: Root): Holder {
  switch (r) {
    case "global":
      return { t: "list", list: { base: { t: "global" }, path: [], level: "nav" } };
    case "space":
      return { t: "list", list: { base: { t: "spaces" }, path: [], level: "space" } };
    case "page":
      return { t: "pages" };
  }
}

/** The list of children of the node at `spot`. */
function inner(spot: Spot): Result<Holder, Miss> {
  if (spot.t === "page") {
    return ok({ t: "list", list: { base: { t: "page", id: spot.id }, path: [], level: "section" } });
  }
  const level = below(spot.list.level);
  if (level === null) return err("kind");
  return ok({ t: "list", list: { base: spot.list.base, path: [...spot.list.path, spot.index], level } });
}

/** Puts `node` into `list` at `place`; `true` when its anchor was missing and it went last. */
function put(list: LayoutNode[], node: LayoutNode, place: Placement): boolean {
  const at = (id: string): number => list.findIndex((n) => n.id === id);
  let index: number;
  let missing = false;
  if (place.before != null) {
    const i = at(place.before);
    [index, missing] = i < 0 ? [list.length, true] : [i, false];
  } else if (place.after != null) {
    const i = at(place.after);
    [index, missing] = i < 0 ? [list.length, true] : [i + 1, false];
  } else if (place.index != null) {
    // `index.clamp(0, len)`; an `i64` beyond 2^53 is a `bigint`, which compares with numbers exactly.
    const i = place.index;
    index = i < 0 ? 0 : i > list.length ? list.length : Number(i);
  } else {
    index = list.length;
  }
  list.splice(index, 0, node);
  return missing;
}

function placed(place: Placement): boolean {
  return place.before != null || place.after != null || place.index != null;
}

function merge(into: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    const stored = getOwn(into, key);
    if (value === null) {
      delete into[key];
    } else if (isJsonObject(value) && isJsonObject(stored)) {
      merge(stored, value);
    } else {
      setOwn(into, key, cloneValue(value));
    }
  }
}

function applySet(node: LayoutNode, values: SetValues): void {
  if (values.title != null) node.title = values.title;
  if (values.label != null) node.label = values.label;
  if (values.icon != null) node.icon = values.icon;
  if (values.description != null) node.description = values.description;
  if (values.params != null) node.params = { ...values.params };
  if (values.props != null) merge(node.props, values.props);
}

function adopt(node: LayoutNode, level: Level): void {
  markOf(node).added = true;
  const lower = below(level);
  const list = kids(node, level);
  if (list !== null && lower !== null) {
    for (const kid of list) adopt(kid, lower);
  }
}

type Visibility = "hidden" | "shown";

/** `Ok(())` is `null`; an error is its warning code. */
type Applied = string | null;

class Resolver {
  tree = new Tree();
  person = false;
  locked = false;

  apply(op: LayoutOp): Applied {
    switch (op.op) {
      case "hide":
        return this.setHidden(op.target, "hidden");
      case "show":
        return this.setHidden(op.target, "shown");
      case "set": {
        const spot = this.tree.nodeAt(op.target);
        if (!spot.ok) return spot.error;
        const node = this.tree.nodeMut(spot.value);
        if (node === null) return "target_missing";
        applySet(node, op.values);
        return null;
      }
      case "move":
        return this.applyMove(op.target, op.parent ?? null, placementOf(op));
      case "add":
        return this.applyAdd(op.parent, op.node, placementOf(op));
      case "remove":
        return this.applyRemove(op.target);
    }
  }

  setHidden(target: string, visibility: Visibility): Applied {
    const spot = this.tree.nodeAt(target);
    if (!spot.ok) return spot.error;
    if (this.person && visibility === "shown" && this.tree.lockedAbove(target)) return "locked";
    const node = this.tree.nodeMut(spot.value);
    if (node === null) return "target_missing";
    node.hidden = visibility === "hidden";
    if (visibility === "shown") markOf(node).lockedHide = false;
    else if (!this.person && this.locked) markOf(node).lockedHide = true;
    return null;
  }

  applyAdd(parent: string, node: LayoutNode, place: Placement): Applied {
    if (!isNodeId(node.id)) return "invalid_op";
    const holder = this.tree.holderAt(parent);
    if (!holder.ok) return holder.error;
    if (holder.value.t === "pages") {
      const existing = getOwn(this.tree.pages, node.id);
      if (existing !== undefined) {
        applySet(existing, setValuesFrom(node));
      } else {
        const page = cloneLayoutNode(node);
        adopt(page, "page");
        setOwn(this.tree.pages, page.id, page);
      }
      return null;
    }
    const list = holder.value.list;
    const level = list.level;
    const nodes = this.tree.listMut(list);
    if (nodes === null) return "parent_missing";
    const at = nodes.findIndex((n) => n.id === node.id);
    if (at >= 0) {
      const existing = nodes[at];
      if (existing !== undefined) applySet(existing, setValuesFrom(node));
      if (!placed(place)) return null;
      const [moved] = nodes.splice(at, 1) as [LayoutNode];
      return put(nodes, moved, place) ? "anchor_missing" : null;
    }
    const added = cloneLayoutNode(node);
    if (level === "section" && added.kind == null) added.kind = "section";
    adopt(added, level);
    return put(nodes, added, place) ? "anchor_missing" : null;
  }

  applyMove(target: string, parent: string | null, place: Placement): Applied {
    const spot = this.tree.nodeAt(target);
    if (!spot.ok) return spot.error;
    if (spot.value.t !== "item") return "kind_mismatch";
    const { list: from, index } = spot.value;
    let to: List;
    if (parent === null) {
      to = cloneList(from);
    } else {
      const holder = this.tree.holderAt(parent);
      if (!holder.ok) return holder.error;
      if (holder.value.t === "list" && holder.value.list.level === from.level) to = holder.value.list;
      else return "kind_mismatch";
    }
    const inside = [...from.path, index];
    if (sameBase(to.base, from.base) && startsWith(to.path, inside)) return "invalid_op";
    const moving = this.tree.nodeMut({ t: "item", list: cloneList(from), index });
    if (moving === null) return "target_missing";
    const id = moving.id;
    if (!sameList(to, from) && (this.tree.listMut(to)?.some((n) => n.id === id) ?? false)) return "id_conflict";
    const source = this.tree.listMut(from);
    if (source === null) return "target_missing";
    const [node] = source.splice(index, 1) as [LayoutNode];
    // Removing the node moved its later siblings up, so the destination is found again by its address.
    let dest = from;
    if (parent !== null) {
      const holder = this.tree.holderAt(parent);
      if (holder.ok && holder.value.t === "list") dest = holder.value.list;
    }
    const nodes = this.tree.listMut(dest);
    if (nodes === null) return "parent_missing";
    return put(nodes, node, place) ? "anchor_missing" : null;
  }

  applyRemove(target: string): Applied {
    const spot = this.tree.nodeAt(target);
    if (!spot.ok) return spot.error;
    const node = this.tree.nodeMut(spot.value);
    if (node === null) return "target_missing";
    if (!markOf(node).added) return this.setHidden(target, "hidden");
    const at = spot.value;
    if (at.t === "page") {
      delete this.tree.pages[at.id];
    } else {
      const nodes = this.tree.listMut(at.list);
      if (nodes === null) return "target_missing";
      nodes.splice(at.index, 1);
    }
    return null;
  }
}

/** The id of a plugin's page: `plugin:<plugin-id>/<page>`. */
export function pluginPage(plugin: string, page: string): string {
  return `plugin:${plugin}/${page}`;
}

/** An id as an address segment: `:` and `/` escaped. */
function segmentText(kind: string, id: string): string {
  return `${kind}:${id.replaceAll(":", "%3A").replaceAll("/", "%2F")}`;
}

function atIndex(index: number | bigint | null | undefined): Placement {
  return index != null ? { index } : {};
}

/** `str::trim_start_matches`: every leading repetition of `prefix` removed. */
function trimStartMatches(text: string, prefix: string): string {
  let rest = text;
  while (prefix.length > 0 && rest.startsWith(prefix)) rest = rest.slice(prefix.length);
  return rest;
}

/** A plugin's contributions as a layer after every overlay; none when the person dismissed it. */
export function pluginLayer(plugin: PluginInput): Layer | null {
  if (plugin.status === "dismissed") return null;
  const id = plugin.id;
  const c = plugin.contributes;
  const spaces: LayoutOp[] = c.spaces.map((s): LayoutOp => ({
    op: "add",
    parent: "space",
    node: layoutNode({
      id: s.id,
      title: s.name,
      ...(s.icon != null ? { icon: s.icon } : {}),
      home: pluginPage(id, s.home),
      plugin: id,
    }),
    place: atIndex(s.index),
  }));
  const pages: LayoutOp[] = c.pages.map((p): LayoutOp => ({
    op: "add",
    parent: "page",
    node: layoutNode({
      id: pluginPage(id, p.id),
      title: p.title,
      ...(p.icon != null ? { icon: p.icon } : {}),
      source: "plugin",
      plugin: id,
      component: pluginPage(id, trimStartMatches(p.component, "./")),
    }),
    place: {},
  }));
  const nav: LayoutOp[] = c.nav.map((n): LayoutOp => ({
    op: "add",
    parent: segmentText("space", n.space),
    node: layoutNode({
      id: `${id}.${n.page}`,
      label: n.label ?? n.page,
      ...(n.icon != null ? { icon: n.icon } : {}),
      page: pluginPage(id, n.page),
    }),
    place: atIndex(n.index),
  }));
  return { overlay: `plugin:${id}`, ops: [...spaces, ...pages, ...nav], person: false, locked: false };
}

function markLocked(nodes: LayoutNode[], level: Level): void {
  for (const node of nodes) {
    if (node.hidden && node[MARK]?.lockedHide === true) node.locked = true;
    const lower = below(level);
    const list = kids(node, level);
    if (lower !== null && list !== null) markLocked(list, lower);
  }
}

/** Applies every layer's ops to a copy of `base`, in order. Ops that cannot apply become warnings. */
export function resolve(base: Layout, layers: readonly Layer[]): Layout {
  const resolver = new Resolver();
  resolver.tree.global = base.global.map(cloneLayoutNode);
  resolver.tree.spaces = base.spaces.map(cloneLayoutNode);
  for (const [key, page] of Object.entries(base.pages)) setOwn(resolver.tree.pages, key, cloneLayoutNode(page));
  const warnings: LayoutWarning[] = base.warnings.map((w) => ({ ...w }));
  for (const layer of layers) {
    resolver.person = layer.person;
    resolver.locked = layer.locked && !layer.person;
    layer.ops.forEach((op, i) => {
      const code = resolver.apply(op);
      if (code !== null) {
        warnings.push({ overlay: layer.overlay, op: i, code, target: layoutOpAddress(op) });
      }
    });
  }
  const tree = resolver.tree;
  markLocked(tree.spaces, "space");
  markLocked(tree.global, "nav");
  for (const page of Object.values(tree.pages)) {
    if (page.hidden && page[MARK]?.lockedHide === true) page.locked = true;
    markLocked(page.sections, "section");
  }
  return {
    schema: base.schema,
    revision: base.revision,
    base: base.base,
    global: tree.global,
    spaces: tree.spaces,
    pages: tree.pages,
    warnings,
  };
}
