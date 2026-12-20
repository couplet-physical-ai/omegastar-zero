// `write_y_checked` records `Written` from each write.
// Tests compare it with a raw page scan, a read-derived oracle and the oracle's Yjs state.
// Generated, damaged, one-word and fixed-attribute pages exercise those checks.
//
// Pages may use byte or UTF-16 offsets, but this test passes no text index except 0.
// Yjs counts UTF-16 units, so both modes create the same page.
//
// Page copies apply updates in a local transaction to preserve the client id and formats.
// yrs `apply_update` preserves both. A remote Yjs transaction assigns the update's client id and may clean up formats.
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import * as Y from "yjs";
import {
  type Doc,
  FRAGMENT,
  HtmlOpts,
  type Kept,
  KeptWhy,
  type Node,
  OpError,
  type PageRead,
  SchemaError,
  UnreadInline,
  WriteSource,
  Written,
  applyToDoc,
  docSchema,
  ensureBlockIds,
  fromHtmlOnto,
  fromMarkdownOnto,
  readFull,
  readY,
  seedNewBlockIds,
  toHtml,
  validate,
  writeYChecked,
  writeYCheckedByReading,
} from "../index.ts";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import { debugStr } from "../rs.ts";
import * as pages from "./one_word/pages.ts";
import { Rng } from "./yjs_review/generate.ts";
import { CaseError } from "./yjs_review/mod.ts";
import { randomOps } from "./yjs_review/opsgen.ts";
import * as unread from "./yjs_review/unread.ts";

/** Cases per property run (`DOCMODEL_CASES` raises it for a long run). */
function cases(dflt: number): number {
  const v = process.env.DOCMODEL_CASES;
  if (v === undefined || !/^\+?\d+$/.test(v)) return dflt;
  const n = Number(v);
  return n <= 0xffff_ffff ? n : dflt;
}

/** Generous wall-clock limits (bun's default is 5 s per test). */
const PROPERTY_MS = 900_000;
const CASE_MS = 300_000;

// ---- Rust `Result<T, String>`: `Err` is a thrown `CaseError`, read back with `res` ----

type Res<T> = { ok: true; value: T } | { ok: false; err: string };

function res<T>(f: () => T): Res<T> {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    if (e instanceof CaseError) return { ok: false, err: e.message };
    throw e;
  }
}

function fail(msg: string): never {
  throw new CaseError(msg);
}

/** `.map_err(|e| format!("{tag}: {e}"))`. */
function mapErr<T>(tag: string, f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof CaseError) throw new CaseError(`${tag}: ${e.message}`);
    throw e;
  }
}

/** `.unwrap_or_else(|e| panic!("{e}"))`. */
function unwrap<T>(r: Res<T>): T {
  if (!r.ok) throw new Error(r.err);
  return r.value;
}

// ---- Rust `Debug` of the values the messages show ----

function dbgStr(s: string): string {
  return debugStr(s);
}

function dbgList(xs: Iterable<string>): string {
  return `[${[...xs].map(dbgStr).join(", ")}]`;
}

function dbgSet(xs: Iterable<string>): string {
  return `{${[...xs].map(dbgStr).join(", ")}}`;
}

function whyName(w: KeptWhy): string {
  const hit = Object.entries(KeptWhy).find(([, v]) => v === w);
  return hit === undefined ? String(w) : hit[0];
}

function dbgKept(k: Kept): string {
  return `Kept { id: ${dbgStr(k.id)}, why: ${whyName(k.why)} }`;
}

function dbgWritten(w: Written): string {
  const kept = w.kept.map(dbgKept).join(", ");
  const replaced = w.attrsReplaced.map((a) => `AttrReplaced { id: ${dbgStr(a.id)}, attr: ${dbgStr(a.attr)} }`);
  return `Written { kept: [${kept}], attrs_replaced: [${replaced.join(", ")}], deleted: ${dbgList(w.deleted)} }`;
}

function dbgRefusal(e: UnreadInline): string {
  return `UnreadInline ${JSON.stringify(e.toJSON())}`;
}

// ---- Snapshot: a page in full but for `HashMap` order ----

/**
 * A page in full but for `HashMap` order: clocks, deleted units per client, per node in document order its item,
 * kind, attributes and a text's formatted pieces. `unordered`: some piece or value encodes in `HashMap` order.
 */
class Snapshot {
  clocks = "";
  deleted = new Map<string, number>();
  lines: string[] = [];
  unordered = false;

  /** A line per node of `top` and below, in document order. */
  walk(top: unknown[]): void {
    const stack = [...top].toReversed();
    for (let c = stack.pop(); c !== undefined; c = stack.pop()) {
      const kids = this.node(c);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }

  /** Pushes the line of `c`; its children. */
  node(c: unknown): unknown[] {
    if (c instanceof Y.XmlElement) {
      const attrs = this.attrs(c.getAttributes() as Record<string, unknown>);
      this.lines.push(`${item(c)} <${c.nodeName}> ${attrs}`);
      return c.toArray();
    }
    if (c instanceof Y.XmlText) {
      const attrs = this.attrs(c.getAttributes() as Record<string, unknown>);
      const line = `${item(c)} text ${attrs} ${pieces(this, c)}`;
      this.lines.push(line);
      return [];
    }
    if (c instanceof Y.XmlFragment) {
      this.lines.push(`${item(c)} fragment`);
      return c.toArray();
    }
    this.lines.push(`unknown child ${String(c)}`);
    return [];
  }

  /** The attributes, keys sorted, values as `value` shows them. */
  attrs(it: Record<string, unknown>): string {
    const m = new Map<string, string>();
    for (const [k, v] of Object.entries(it)) m.set(k, value(this, v));
    return dbgMap(m);
  }
}

/** `BTreeMap<String, String>` Debug. */
function dbgMap(m: Map<string, string>): string {
  const keys = [...m.keys()].toSorted(json.cmpStr);
  return `{${keys.map((k) => `${dbgStr(k)}: ${dbgStr(m.get(k) ?? "")}`).join(", ")}}`;
}

/** The Yjs branch id of a type (`Branch::id`). */
function item(x: { _item: Y.Item | null }): string {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- yjs exposes a type's parent item only as `_item`
  const it = x._item;
  return it === null ? "Root" : `Nested(<${it.id.client}#${it.id.clock}>)`;
}

function pieces(s: Snapshot, t: Y.XmlText): string {
  const out: string[] = [];
  for (const d of t.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
    const attrs = Object.entries(d.attributes ?? {});
    s.unordered ||= attrs.length > 1;
    const formats = new Map<string, string>();
    for (const [k, v] of attrs) formats.set(k, canon(s, v));
    out.push(`${value(s, d.insert)}${dbgMap(formats)}`);
  }
  return out.join("|");
}

/** An attribute or delta value: a Yjs type as its string, any other value as `canon`. */
function value(s: Snapshot, v: unknown): string {
  if (v instanceof Y.AbstractType) return v.toString();
  return canon(s, v);
}

/** `a` with its maps' keys sorted. */
function canon(s: Snapshot, a: unknown): string {
  if (a === null) return "Null";
  if (a === undefined) return "Undefined";
  if (typeof a === "boolean") return `Bool(${a})`;
  if (typeof a === "number") return `Number(${a})`;
  if (typeof a === "bigint") return `BigInt(${a})`;
  if (typeof a === "string") return `String(${dbgStr(a)})`;
  if (a instanceof Uint8Array) return `Buffer(${Buffer.from(a).toString("hex")})`;
  if (Array.isArray(a)) return `[${a.map((x) => dbgStr(canon(s, x))).join(", ")}]`;
  if (typeof a === "object") {
    const entries = Object.entries(a as Record<string, unknown>);
    s.unordered ||= entries.length > 1;
    const kv = new Map<string, string>();
    for (const [k, v] of entries) kv.set(k, canon(s, v));
    return dbgMap(kv);
  }
  return String(a);
}

/** A fresh Yjs page (both offset kinds are the same yjs doc; see the header). */
function ydoc(utf16: boolean): [Y.Doc, Y.XmlFragment] {
  void utf16;
  const y = new Y.Doc();
  return [y, y.getXmlFragment(FRAGMENT)];
}

type Parent = Y.XmlFragment | Y.XmlElement;

/** Appends an element `tag` to `parent`, then sets its attributes (as yrs's `push_back` + `insert_attribute`). */
function el(parent: Parent, tag: string, attrs: [string, Json][]): Y.XmlElement {
  const e = new Y.XmlElement(tag);
  parent.push([e]);
  const set = e.setAttribute.bind(e) as (k: string, v: unknown) => void;
  for (const [k, v] of attrs) set(k, v);
  return e;
}

/** A paragraph with `attrs` holding one text run `text`. */
function para(parent: Parent, attrs: [string, Json][], text: string): Y.XmlElement {
  const p = el(parent, "paragraph", attrs);
  p.push([new Y.XmlText(text)]);
  return p;
}

/** An empty text run appended to `p`. */
function run(p: Y.XmlElement): Y.XmlText {
  const t = new Y.XmlText("");
  p.push([t]);
  return t;
}

// ---- tests (Rust `mod tests`) ----

/** Where a whole-page write came from (what `WriteSource` borrows). */
type Src = { kind: "Json" } | { kind: "Markdown"; text: string } | { kind: "Html"; text: string };
const SRC_JSON: Src = { kind: "Json" };

function source(src: Src): WriteSource {
  switch (src.kind) {
    case "Json":
      return WriteSource.Json;
    case "Markdown":
      return WriteSource.Markdown(src.text);
    case "Html":
      return WriteSource.Html(src.text);
  }
}

/** `Result<Written, UnreadInline>`. */
type Outcome = { ok: true; value: Written } | { ok: false; err: UnreadInline };

function outcome(f: () => Written): Outcome {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    if (e instanceof UnreadInline) return { ok: false, err: e };
    throw e;
  }
}

function writtenEq(a: Written, b: Written): boolean {
  return JSON.stringify(a.toJSON()) === JSON.stringify(b.toJSON());
}

function outcomeEq(a: Outcome, b: Outcome): boolean {
  if (a.ok && b.ok) return writtenEq(a.value, b.value);
  if (!a.ok && !b.ok) return JSON.stringify(a.err.toJSON()) === JSON.stringify(b.err.toJSON());
  return false;
}

function dbgOutcome(o: Outcome): string {
  return o.ok ? `Ok(${dbgWritten(o.value)})` : `Err(${dbgRefusal(o.err)})`;
}

function cloneWritten(w: Written): Written {
  return new Written(
    w.kept.map((k) => ({ id: k.id, why: k.why })),
    w.attrsReplaced.map((a) => ({ id: a.id, attr: a.attr })),
    [...w.deleted],
  );
}

/**
 * One case run both ways: the write-derived outcome, class membership and whether the Yjs updates match byte for byte.
 * The class contains a reduced holder omitted by the post-write read.
 */
interface Agreed {
  outcome: Outcome;
  class: boolean;
  bytes: boolean;
}

/** A copy of `y` with its client id and offset kind, so the same write makes the same update on every copy. */
function copy(y: Y.Doc): [Y.Doc, Y.XmlFragment] {
  return decoded(update(y), y);
}

/** A fresh doc with `like`'s client id and offset kind, holding update `bytes`. */
function decoded(bytes: Uint8Array, like: Y.Doc): [Y.Doc, Y.XmlFragment] {
  const c = new Y.Doc();
  c.clientID = like.clientID;
  const f = c.getXmlFragment(FRAGMENT);
  try {
    c.transact((tr) => {
      Y.applyUpdate(c, bytes);
      // `applyUpdate` marks the transaction remote. Yjs would then assign the update's client id and clean up formats.
      // Setting `tr.local` preserves the client id and formats, so the copy stays exact as it does with yrs.
      tr.local = true;
    });
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
  return [c, f];
}

/** `next` written by `writeYChecked` on page `y`, fresh ids from `seed`. */
function writeSeeded([, f]: [Y.Doc, Y.XmlFragment], next: Doc, src: Src, seed: bigint): Outcome {
  seedNewBlockIds(seed);
  try {
    return outcome(() => writeYChecked(f, next, source(src)));
  } finally {
    seedNewBlockIds(undefined);
  }
}

/**
 * Write `next` to two copies of `y` using the same fresh ids.
 * Run the oracle on one copy and `writeYChecked` on the other.
 * Compare refusals, Yjs state, the raw page scan and `Written` against the oracle.
 */
function agree(y: Y.Doc, next: Doc, src: Src, seed: bigint): Agreed {
  const before = Before.of(y);
  const [a, fa] = copy(y);
  const [b, fb] = copy(y);
  let want: Outcome;
  let got: Outcome;
  try {
    seedNewBlockIds(seed);
    want = outcome(() => writeYCheckedByReading(fa, next, source(src)));
    seedNewBlockIds(seed);
    got = outcome(() => writeYChecked(fb, next, source(src)));
  } finally {
    seedNewBlockIds(undefined);
  }
  const bytes = sameYjs([a, fa], [b, fb]);
  let cls: boolean;
  if (got.ok && want.ok) {
    cls = written(got.value, want.value, before, [b, fb], next);
  } else if (outcomeEq(got, want)) {
    cls = false;
  } else {
    fail(`the writes refused differently\nby reading: ${dbgOutcome(want)}\nfrom write: ${dbgOutcome(got)}`);
  }
  return { outcome: got, class: cls, bytes };
}

/** Checks `got` against the page `y` after the write and against the oracle's `want`; true in the class. */
function written(
  got: Written,
  want: Written,
  before: Before,
  [y, f]: [Y.Doc, Y.XmlFragment],
  next: Doc,
): boolean {
  const after = scan(y);
  truth(got, before, after, ids(next.root()));
  const read = ids(readFull(f).doc.root());
  const ws = witnesses(got, before, read);
  if (ws.size === 0) {
    sameAsOracle(got, want);
  } else {
    coversOracle(got, want, [before, after], ws);
  }
  return ws.size > 0;
}

// --- The ground truth: a raw scan of the page ---

/**
 * One page element: its Yjs child path, tag, stored `blockId` and read id.
 * `ensureBlockIds` writes ids to a copy, revealing derived ids for blocks without stored ids.
 */
interface Placed {
  path: number[];
  tag: string;
  stored: string | undefined;
  read: string | undefined;
}

const pathKey = (path: readonly number[]): string => path.join(".");

/** Every element of the page in `y`, any depth (iterative), in document order. */
function scan(y: Y.Doc): Placed[] {
  const [, cf] = copy(y);
  ensureBlockIds(cf);
  const f = y.getXmlFragment(FRAGMENT);
  const raw = elements(f);
  const read = elements(cf);
  if (raw.length !== read.length) fail("ensure_block_ids changed the page's elements");
  return raw.map(([path, tag, stored], i) => ({ path, tag, stored, read: read[i]?.[2] }));
}

type Raw = [number[], string, string | undefined];

function elements(f: Y.XmlFragment): Raw[] {
  const out: Raw[] = [];
  const stack: [unknown, number[]][] = f.toArray().map((c, i) => [c, [i]]);
  stack.reverse();
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [c, path] = top;
    if (!(c instanceof Y.XmlElement)) continue;
    const kids: [unknown, number[]][] = c.toArray().map((k, i) => [k, [...path, i]]);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i] as [unknown, number[]]);
    out.push([path, c.nodeName, storedId(c)]);
  }
  return out;
}

function storedId(e: Y.XmlElement): string | undefined {
  const v: unknown = e.getAttribute("blockId");
  return typeof v === "string" ? v : undefined;
}

/** Every id an element of the page carries, stored or read. */
function carried(page: readonly Placed[]): Set<string> {
  const out = new Set<string>();
  for (const p of page) {
    if (p.stored !== undefined) out.add(p.stored);
    if (p.read !== undefined) out.add(p.read);
  }
  return out;
}

/**
 * The pre-write page state includes read block ids and every id carried by its elements.
 * It also records ids stored inside unknown elements and textblocks that hold unreadable inline elements.
 */
class Before {
  readonly ids: string[];
  readonly carried: Set<string>;
  readonly inner: Set<string>;
  readonly unreadInline: Set<string>;

  constructor(blockIds: string[], carriedIds: Set<string>, inner: Set<string>, unreadInline: Set<string>) {
    this.ids = blockIds;
    this.carried = carriedIds;
    this.inner = inner;
    this.unreadInline = unreadInline;
  }

  static of(y: Y.Doc): Before {
    const f = y.getXmlFragment(FRAGMENT);
    const blockIds = orderedIds(readFull(f).doc.root());
    const page = scan(y);
    const inner = new Set<string>();
    for (const p of within(page, unknownPaths(page))) if (p.stored !== undefined) inner.add(p.stored);
    return new Before(blockIds, carried(page), inner, unreadInlineOf(y));
  }
}

/** A node type this version does not know. */
function unknown(tag: string): boolean {
  return docSchema().node(tag) === undefined;
}

function unknownPaths(page: readonly Placed[]): number[][] {
  return page.filter((p) => unknown(p.tag)).map((p) => p.path);
}

function startsWith(path: readonly number[], prefix: readonly number[]): boolean {
  return prefix.every((x, i) => path[i] === x);
}

/** The elements of `page` strictly inside one at an `outer` path. */
function within(page: readonly Placed[], outer: readonly (readonly number[])[]): Placed[] {
  return page.filter((p) => outer.some((o) => p.path.length > o.length && startsWith(p.path, o)));
}

/**
 * Stored ids for textblocks with unreadable inline children: an unknown schema node or one missing a required attr.
 * The reader cannot read either kind of child.
 */
function unreadInlineOf(y: Y.Doc): Set<string> {
  const f = y.getXmlFragment(FRAGMENT);
  const out = new Set<string>();
  const stack = childElements(f);
  for (let e = stack.pop(); e !== undefined; e = stack.pop()) {
    const inner = childElements(e);
    if (textlike(e.nodeName) && inner.some((c) => !understood(c))) {
      const id = storedId(e);
      if (id !== undefined) out.add(id);
    }
    stack.push(...inner);
  }
  return out;
}

function childElements(parent: Parent): Y.XmlElement[] {
  return parent.toArray().filter((c): c is Y.XmlElement => c instanceof Y.XmlElement);
}

/**
 * An inline node of the schema with a value for every attr the schema requires (`requiredWithout`: when its other
 * attr has none either).
 */
function understood(e: Y.XmlElement): boolean {
  const hit = docSchema().node(e.nodeName);
  if (hit === undefined || !hit[1].inline) return false;
  const spec = hit[1];
  const attrs = e.getAttributes() as Record<string, unknown>;
  const set = (name: string): boolean => Object.hasOwn(attrs, name) && attrs[name] !== null;
  const needed = (o: string | undefined): boolean => o !== undefined && !set(o);
  return spec.attrs.filter((a) => a.required || needed(a.requiredWithout)).every((a) => set(a.name));
}

/** A node type whose children are inline content (or code text). */
function textlike(tag: string): boolean {
  const hit = docSchema().node(tag);
  return hit !== undefined && (hit[1].inlineContent(docSchema()) || hit[1].code);
}

function orderedIds(root: Node): string[] {
  const out: string[] = [];
  const stack = [root];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    const id = n.blockId();
    if (id !== undefined) out.push(id);
    for (let i = n.content.length - 1; i >= 0; i--) stack.push(n.content[i] as Node);
  }
  return out;
}

function ids(root: Node): Set<string> {
  return new Set(orderedIds(root));
}

/**
 * `deleted` must list exactly the read ids no element carries after the write.
 * Every kept entry must name a page element.
 * Stored ids lost from `next` must be kept or covered by a kept unknown element.
 */
function truth(w: Written, before: Before, after: readonly Placed[], next: ReadonlySet<string>): void {
  const now = carried(after);
  const gone = before.ids.filter((id) => !now.has(id));
  if (w.deleted.length !== gone.length || w.deleted.some((d, i) => d !== gone[i])) {
    fail(`deleted ${dbgList(w.deleted)}, but the page lost ${dbgList(gone)}\n${dbgWritten(w)}`);
  }
  const off = w.kept.find((k) => !onPage(k, now, after));
  if (off !== undefined) fail(`kept ${dbgKept(off)} is not on the page\n${dbgWritten(w)}`);
  renamed(w, before, after, next);
  const covered = unknownCovers(w, before, [after, now]);
  const kept = new Set(w.kept.map((k) => k.id));
  const outside = after.filter((p) => !covered.has(pathKey(p.path)));
  const stayed = outside
    .map((p) => p.stored)
    .filter((g): g is string => g !== undefined && before.carried.has(g));
  const missed = stayed.filter((g) => !next.has(g) && !kept.has(g));
  if (missed.length > 0) fail(`on the page, not in next, not kept: ${dbgList(missed)}\n${dbgWritten(w)}`);
}

/**
 * Ruled: a kept unknown element's entry covers all inside it. No entry names only elements inside one; no id stored
 * inside an unknown element before is deleted, and all of them stay. Returns the paths it covers.
 */
function unknownCovers(w: Written, before: Before, [after, now]: [readonly Placed[], ReadonlySet<string>]): Set<string> {
  const kept = (p: Placed): boolean => w.kept.some((k) => names(p, k.id));
  const outer = after
    .filter((p) => unknown(p.tag))
    .filter(kept)
    .map((p) => p.path);
  const inner = new Set(within(after, outer).map((p) => pathKey(p.path)));
  const listed = (k: Kept): boolean => after.filter((p) => names(p, k.id)).every((p) => inner.has(pathKey(p.path)));
  const k = w.kept.find(listed);
  if (k !== undefined) fail(`kept ${dbgKept(k)} is inside a kept unknown element\n${dbgWritten(w)}`);
  const d = w.deleted.find((x) => before.inner.has(x));
  if (d !== undefined) fail(`deleted ${d}, stored inside an unknown element\n${dbgWritten(w)}`);
  const g = [...before.inner].find((x) => !now.has(x));
  if (g !== undefined) fail(`${g}, stored inside an unknown element, left the page\n${dbgWritten(w)}`);
  return inner;
}

/**
 * A kept id also present in `next` marks a holder kept in place while its moved or retyped copy gets a fresh id.
 * Its count must match fresh stored ids absent from both `next` and the previous page.
 */
function renamed(w: Written, before: Before, after: readonly Placed[], next: ReadonlySet<string>): void {
  const both = w.kept.map((k) => k.id).filter((id) => next.has(id));
  const stored = after.map((p) => p.stored).filter((g): g is string => g !== undefined);
  const fresh = stored.filter((g) => !next.has(g) && !before.carried.has(g));
  if (both.length !== fresh.length) {
    fail(`kept ids next holds ${dbgList(both)}, fresh ids ${dbgList(fresh)}\n${dbgWritten(w)}`);
  }
}

/** An entry names an element on the page: by an id it carries, or by its handle's tag and path. */
function onPage(k: Kept, now: ReadonlySet<string>, after: readonly Placed[]): boolean {
  return now.has(k.id) || after.some((p) => byHandle(p, k.id));
}

/** `<tag>@<i.j.k>` (`Damage` handle of an element without a block id) names `p`. */
function byHandle(p: Placed, id: string): boolean {
  const at = id.lastIndexOf("@");
  if (at < 0) return false;
  const tag = id.slice(0, at);
  const steps = id.slice(at + 1).split(".");
  if (!steps.every((s) => /^\+?[0-9]+$/.test(s) && Number(s) <= Number.MAX_SAFE_INTEGER)) return false;
  const path = steps.map(Number);
  return p.tag === tag && path.length === p.path.length && path.every((x, i) => x === p.path[i]);
}

// --- The oracle: `Written` read from the page ---

/**
 * Witnesses are kept ids present in the pre-write read but absent from the post-write read.
 * The post-write fit dropped their holders, so the oracle does not walk into them.
 */
function witnesses(w: Written, before: Before, read: ReadonlySet<string>): Set<string> {
  const was = new Set(before.ids);
  return new Set(w.kept.map((k) => k.id).filter((id) => was.has(id) && !read.has(id)));
}

function keptEq(a: readonly Kept[], b: readonly Kept[]): boolean {
  return a.length === b.length && a.every((k, i) => k.id === b[i]?.id && k.why === b[i]?.why);
}

function sameAsOracle(got: Written, want: Written): void {
  const replaced = JSON.stringify(got.attrsReplaced) === JSON.stringify(want.attrsReplaced);
  if (keptEq(got.kept, want.kept) && replaced) return;
  fail(`Written differs\nby reading: ${dbgWritten(want)}\nfrom write: ${dbgWritten(got)}`);
}

/**
 * In the class, the oracle's kept ids and reasons (`sameWhy`) must appear in order.
 * Every other entry must be inside a left-out holder.
 */
function coversOracle(
  got: Written,
  want: Written,
  [before, after]: [Before, readonly Placed[]],
  ws: ReadonlySet<string>,
): void {
  let rest = 0;
  for (const k of want.kept) {
    let g: Kept | undefined;
    while (rest < got.kept.length) {
      const c = got.kept[rest] as Kept;
      rest += 1;
      if (c.id === k.id) {
        g = c;
        break;
      }
    }
    if (g === undefined) {
      fail(`kept lacks the oracle's ${dbgKept(k)}\nby reading: ${dbgWritten(want)}\nfrom write: ${dbgWritten(got)}`);
    }
    mapErrSuffix(`\nby reading: ${dbgWritten(want)}\nfrom write: ${dbgWritten(got)}`, () => sameWhy(g, k, before, ws));
  }
  const at = new Map(after.map((p) => [pathKey(p.path), p]));
  const extra = (k: Kept): boolean => !want.kept.some((w) => w.id === k.id);
  const k = got.kept.filter(extra).find((x) => !inside(x, after, at, ws));
  if (k !== undefined) {
    fail(`${dbgKept(k)} is not inside a left-out holder ${dbgSet(ws)}\nfrom write: ${dbgWritten(got)}`);
  }
}

/** `.map_err(|e| format!("{e}{suffix}"))`. */
function mapErrSuffix(suffix: string, f: () => void): void {
  try {
    f();
  } catch (e) {
    if (e instanceof CaseError) throw new CaseError(`${e.message}${suffix}`);
    throw e;
  }
}

/**
 * Reasons may differ for a witness whose stored textblock holds unreadable inline content (`Before.unreadInline`).
 * The oracle reports `UnreadBlock`; the write reports `UnreadInline`.
 */
function sameWhy(got: Kept, want: Kept, before: Before, ws: ReadonlySet<string>): void {
  const pair = want.why === KeptWhy.UnreadBlock && got.why === KeptWhy.UnreadInline;
  if (got.why === want.why || (pair && ws.has(got.id) && before.unreadInline.has(got.id))) return;
  fail(`${got.id} kept as ${whyName(got.why)}, the oracle says ${whyName(want.why)}`);
}

/** `p` carries `id`, or `id` is its handle. */
function names(p: Placed, id: string): boolean {
  return p.stored === id || p.read === id || byHandle(p, id);
}

/** True when a named element `k` has an ancestor with a witness id. */
function inside(k: Kept, after: readonly Placed[], at: ReadonlyMap<string, Placed>, ws: ReadonlySet<string>): boolean {
  const holder = (p: Placed): boolean =>
    (p.stored !== undefined && ws.has(p.stored)) || (p.read !== undefined && ws.has(p.read));
  const up = (p: Placed): boolean => {
    for (let n = 1; n < p.path.length; n++) {
      const a = at.get(pathKey(p.path.slice(0, n)));
      if (a !== undefined && holder(a)) return true;
    }
    return false;
  };
  return after.filter((p) => names(p, k.id)).some(up);
}

// --- The Yjs state after the write ---

/**
 * The writes match when their Yjs updates are byte-identical.
 * yrs may encode formats or map values in `HashMap` order, so updates can differ in bytes.
 * Equal-length updates that decode to the same full tree also match.
 */
function sameYjs(a: [Y.Doc, Y.XmlFragment], b: [Y.Doc, Y.XmlFragment]): boolean {
  const [ua, ub] = [update(a[0]), update(b[0])];
  if (bytesEq(ua, ub)) return true;
  const live = snapshot(a[0], a[1]);
  sameTree("the writes left different Yjs (by reading, from write)", live, snapshot(b[0], b[1]));
  if (ua.length !== ub.length || !live.unordered) {
    fail("the updates differ in bytes, and nothing is encoded in HashMap order");
  }
  sameDecoded([ua, ub], a[0]);
  return false;
}

function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Each update applied to a fresh doc: the two trees are equal in full. */
function sameDecoded([ua, ub]: [Uint8Array, Uint8Array], like: Y.Doc): void {
  const [da, db] = [freshTree(ua, like), freshTree(ub, like)];
  sameTree("the updates decode to different trees (by reading, from write)", da, db);
}

function freshTree(bytes: Uint8Array, like: Y.Doc): Snapshot {
  const [y, f] = decoded(bytes, like);
  return snapshot(y, f);
}

/** `x` and `y` hold the same tree in full, the same clocks and as many deleted units per client (`what` the error). */
function sameTree(what: string, x: Snapshot, y: Snapshot): void {
  const n = Math.min(x.lines.length, y.lines.length);
  for (let i = 0; i < n; i++) {
    if (x.lines[i] !== y.lines[i]) fail(`${what}\n${x.lines[i]}\n${y.lines[i]}`);
  }
  const dx = dbgDeleted(x.deleted);
  const dy = dbgDeleted(y.deleted);
  if (x.clocks === y.clocks && dx === dy && x.lines.length === y.lines.length) return;
  fail(
    `${what}: clocks, deleted units and nodes\n(${x.clocks}, ${dx}, ${x.lines.length})\n(${y.clocks}, ${dy}, ${y.lines.length})`,
  );
}

function dbgDeleted(m: Map<string, number>): string {
  const keys = [...m.keys()].toSorted(json.cmpStr);
  return `{${keys.map((k) => `${dbgStr(k)}: ${m.get(k)}`).join(", ")}}`;
}

function update(y: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(y);
}

function snapshot(y: Y.Doc, f: Y.XmlFragment): Snapshot {
  const s = new Snapshot();
  const sv = [...Y.decodeStateVector(Y.encodeStateVector(y))].toSorted((p, q) => p[0] - q[0]);
  s.clocks = `StateVector(${sv.map(([c, k]) => `${c}: ${k}`).join(", ")})`;
  s.deleted = deletions(y);
  s.walk(f.toArray());
  return s;
}

/** Deleted clock units per client: counted, as a `HashMap` order may permute the clocks of the items one call made. */
function deletions(y: Y.Doc): Map<string, number> {
  const ds = Y.snapshot(y).ds;
  const out = new Map<string, number>();
  for (const [c, ranges] of ds.clients) out.set(String(c), ranges.reduce((n, r) => n + r.len, 0));
  return out;
}

// --- The pages and their edits ---

function md(d: Doc): string {
  return unread.md(d);
}

const WORDS = [
  "alpha",
  "beta",
  "gamma",
  "omega",
  "first",
  "second",
  "there",
  "styled",
  "inside",
  "Hello",
  "number",
  "QzTok",
] as const;

/** `s.replacen(from, to, 1)`. */
function replaceFirst(s: string, from: string, to: string): string {
  const at = s.indexOf(from);
  return at < 0 ? s : `${s.slice(0, at)}${to}${s.slice(at + from.length)}`;
}

/** `src` with one word it holds (picked at random) replaced. */
function touch(src: string, rng: Rng): string {
  const held = WORDS.filter((w) => src.includes(w));
  if (held.length === 0) return src;
  return replaceFirst(src, held[rng.below(held.length)] as string, "edited");
}

/** The page read `read` edited one way: random JSON edits, or a markdown or HTML round trip touching a word. */
function edited(read: Doc, edit: number, rng: Rng): [Doc, Src] {
  switch (edit % 3) {
    case 0:
      return [jsonEdits(read, rng), SRC_JSON];
    case 1: {
      const text = touch(md(read), rng);
      return [fromMarkdownOnto(read, text), { kind: "Markdown", text }];
    }
    default: {
      const text = touch(toHtml(read, HtmlOpts.default()), rng);
      return [fromHtmlOnto(read, text), { kind: "Html", text }];
    }
  }
}

/** `validate(v).ok()`: a refusal is `undefined`, anything else thrown is a bug. */
function validated(v: Json): Doc | undefined {
  try {
    return validate(v);
  } catch (e) {
    if (e instanceof SchemaError) return undefined;
    throw e;
  }
}

/** One to four random edits of the document's JSON, each kept when the result still validates. */
function jsonEdits(read: Doc, rng: Rng): Doc {
  let doc = read.clone();
  const n = rng.below(4);
  for (let i = 0; i <= n; i++) {
    const v: Json = doc.toJson();
    mutate(v, rng);
    const d = validated(v);
    if (d !== undefined) doc = d;
  }
  return doc;
}

function mutate(v: Json, rng: Rng): void {
  const nodes = pointers(v);
  const at = nodes[rng.below(nodes.length)] as string;
  switch (rng.below(6)) {
    case 0:
      setText(v, nodes, rng);
      break;
    case 1:
      setAttr(v, at);
      break;
    case 2:
      dropChild(v, at, rng);
      break;
    case 3:
      moveTop(v, rng);
      break;
    case 4:
      retype(v, at);
      break;
    default:
      reverseTop(v);
  }
}

/** `Value::pointer` (RFC 6901). */
function pointer(v: Json, p: string): Json | undefined {
  if (p === "") return v;
  if (!p.startsWith("/")) return undefined;
  let at: Json | undefined = v;
  for (const raw of p.slice(1).split("/")) {
    const tok = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(at)) {
      if (!/^(0|[1-9][0-9]*)$/.test(tok)) return undefined;
      at = at[Number(tok)];
    } else if (json.isObject(at)) {
      at = json.get(at, tok);
    } else {
      return undefined;
    }
    if (at === undefined) return undefined;
  }
  return at;
}

/** `v.get(key)` on an object (`None` on any other value). */
function get(v: Json | undefined, key: string): Json | undefined {
  return json.isObject(v) ? json.get(v, key) : undefined;
}

/** serde_json `IndexMut<&str>` on an object's field: a missing or null value becomes an empty object. */
function objectAt(n: JsonObject, key: string): JsonObject {
  const a = json.get(n, key);
  if (json.isObject(a)) return a;
  if (a !== undefined && a !== null) throw new Error(`cannot access a key in a JSON ${json.kindOf(a)}`);
  const fresh: JsonObject = {};
  json.set(n, key, fresh);
  return fresh;
}

/** JSON pointers of every node, the root (`""`) first. */
function pointers(v: Json): string[] {
  const out: string[] = [];
  const stack: [Json, string][] = [[v, ""]];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [n, at] = top;
    const content = get(n, "content");
    if (Array.isArray(content)) content.forEach((c, i) => stack.push([c, `${at}/content/${i}`]));
    out.push(at);
  }
  return out;
}

function setText(v: Json, nodes: readonly string[], rng: Rng): void {
  const texts = nodes.filter((p) => pointer(v, `${p}/text`) !== undefined);
  if (texts.length === 0) return;
  const n = pointer(v, texts[rng.below(texts.length)] as string);
  if (json.isObject(n) && json.has(n, "text")) json.set(n, "text", "edited words");
}

/** Sets an attr the node's type has (a valid value): what a whole-page write replaces a stored value with. */
function setAttr(v: Json, at: string): void {
  const n = pointer(v, at);
  if (n === undefined) return;
  let set: [string, Json];
  switch (get(n, "type")) {
    case "paragraph":
    case "heading":
      set = ["textAlign", "center"];
      break;
    case "panel":
      set = ["kind", "note"];
      break;
    case "codeBlock":
      set = ["language", "rust"];
      break;
    case "tableCell":
    case "tableHeader":
      set = ["colspan", 1];
      break;
    case "column":
      set = ["width", 50];
      break;
    case "image":
      set = ["naturalWidth", 640];
      break;
    default:
      return;
  }
  if (!json.isObject(n)) return;
  const attrs = objectAt(n, "attrs");
  json.set(attrs, set[0], set[1]);
  if (set[0] === "colspan") json.set(objectAt(n, "attrs"), "colwidth", null);
}

function dropChild(v: Json, at: string, rng: Rng): void {
  const c = pointer(v, `${at}/content`);
  if (!Array.isArray(c)) return;
  if (c.length > 0) c.splice(rng.below(c.length), 1);
}

function moveTop(v: Json, rng: Rng): void {
  const c = get(v, "content");
  if (!Array.isArray(c)) return;
  if (c.length > 1) {
    const [b] = c.splice(rng.below(c.length), 1);
    c.splice(rng.below(c.length + 1), 0, b as Json);
  }
}

function retype(v: Json, at: string): void {
  const n = pointer(v, at);
  if (!json.isObject(n)) return;
  switch (get(n, "type")) {
    case "paragraph":
      json.set(n, "type", "heading");
      json.set(objectAt(n, "attrs"), "level", 2);
      break;
    case "heading": {
      json.set(n, "type", "paragraph");
      const a = get(n, "attrs");
      if (json.isObject(a)) json.remove(a, "level");
      break;
    }
    default:
  }
}

function reverseTop(v: Json): void {
  const c = get(v, "content");
  if (Array.isArray(c)) c.reverse();
}

/**
 * A damaged page has a linkCard without url, an entityLink without kind and id, and an unknown block.
 * It also has an unknown inline element, raw CSS and a quote with an id-less unknown block.
 */
function damagedPage(utf16: boolean): Y.Doc {
  const [y, f] = ydoc(utf16);
  y.transact(() => {
    const h = el(f, "heading", [
      ["blockId", "hdamaged01"],
      ["level", 2],
    ]);
    h.push([new Y.XmlText("Status")]);
    para(f, [["blockId", "p1aaaaaaaa"]], "first");
    el(f, "linkCard", [["blockId", "lcbad00001"]]);
    const pb = para(f, [["blockId", "pbad000001"]], "hi ");
    el(pb, "entityLink", [["label", "@Ana"]]);
    pb.push([new Y.XmlText(" there")]);
    para(f, [["blockId", "p2aaaaaaaa"]], "second");
    el(f, "futureBlock", [["blockId", "future0001"]]);
    const pe = para(f, [["blockId", "pe00000001"]], "Hello ");
    el(pe, "futureInline", [["flavor", "newer"]]).push([new Y.XmlText("hidden inner")]);
    pe.push([new Y.XmlText("world and more")]);
    para(
      f,
      [
        ["blockId", "pcss000001"],
        ["textAlign", "position:absolute;left:0"],
      ],
      "styled",
    );
    const q = el(f, "blockquote", [["blockId", "bq00000001"]]);
    para(q, [["blockId", "pq00000001"]], "inside");
    el(q, "futureBlock", []);
  });
  return y;
}

/**
 * Probe values outside their rules occur in blocks, a column, cells and an image, with unknown elements.
 * A table has two clamped cells. A fixed paragraph holds a fixed status atom and a dead link.
 */
function fixedPage(utf16: boolean): Y.Doc {
  const [y, f] = ydoc(utf16);
  y.transact(() => {
    para(
      f,
      [
        ["blockId", "pprobe0001"],
        ["textAlign", "left;position:fixed;top:0"],
      ],
      "alpha",
    );
    columns(f);
    const code = el(f, "codeBlock", [
      ["blockId", "kprobe0001"],
      ["language", 'js" onload="x'],
    ]);
    code.push([new Y.XmlText("beta")]);
    const panel = el(f, "panel", [
      ["blockId", "nprobe0001"],
      ["kind", 'info" onmouseover="x'],
    ]);
    para(panel, [], "gamma");
    table(f, "tprobe0001", 1);
    table(f, "tprobe0002", 2);
    el(f, "image", [
      ["blockId", "iprobe0001"],
      ["width", "999px;position:fixed"],
      ["naturalWidth", 99_999],
    ]);
    const c = el(f, "constructor", [
      ["blockId", "uprobe0001"],
      ["style", "position:fixed"],
    ]);
    para(c, [], "hidden one");
    el(f, "__proto__", [["blockId", "uprobe0002"]]);
    const p = para(f, [["blockId", "pprobe0002"]], "omega ");
    el(p, "__proto__", [["class", "evil"]]);
    inlineFixes(f);
  });
  return y;
}

function columns(f: Y.XmlFragment): void {
  const cols = el(f, "columns", [["blockId", "cprobe0001"]]);
  const c1 = el(cols, "column", [["width", "calc(100%);background:url(javascript:x)"]]);
  para(c1, [], "first");
  const c2 = el(cols, "column", [["width", 50]]);
  para(c2, [], "second");
}

/** A table of one row of three cells, the first `bad` with spans below their minimum (read as clamped). */
function table(f: Y.XmlFragment, id: string, bad: number): void {
  const t = el(f, "table", [["blockId", id]]);
  const row = el(t, "tableRow", []);
  for (let i = 0; i < 3; i++) {
    const spans: [string, Json][] =
      i < bad
        ? [
            ["colspan", 0],
            ["rowspan", -5],
          ]
        : [];
    const cell = el(row, "tableCell", spans);
    para(cell, [], i === 0 ? "inside" : "there");
  }
}

/** A paragraph whose first fix is its status atom's (`tone`), then its own `textAlign`, holding a dead link. */
function inlineFixes(f: Y.XmlFragment): void {
  const p = para(
    f,
    [
      ["blockId", "pinline001"],
      ["textAlign", "evil"],
    ],
    "number ",
  );
  el(p, "status", [
    ["text", "ok"],
    ["tone", "evil"],
  ]);
  const attrs = { link: { href: "javascript:alert(1)" } };
  run(p).insert(0, "linked words", attrs);
}

// --- The cases ---

/** `edit` 0-2 as in `edited`; 3: random block ops on the read (`unread.run`'s JSON edit). */
function unreadCase(seed: bigint, edit: number): Agreed {
  const pg = unread.page(seed, 0xdeadn);
  const rng = new Rng(seed ^ 0xbeefn);
  const [next, src] = edit === 3 ? [opsEdit(pg.read, rng), SRC_JSON] : edited(pg.read.doc, edit, rng);
  return mapErr(`unread page, seed ${seed} edit ${edit}`, () => agree(pg.y, next, src, seed));
}

function opsEdit(read: PageRead, rng: Rng): Doc {
  const ops = randomOps(read.doc, rng);
  try {
    return applyToDoc(read.doc, read.aliases, ops)[0];
  } catch (e) {
    if (e instanceof OpError) return read.doc.clone();
    throw e;
  }
}

/** One edit of the read of page `y` (`edit` as in `edited`), written both ways. */
function builtCase(y: Y.Doc, seed: bigint, edit: number): Agreed {
  const f = y.getXmlFragment(FRAGMENT);
  const read = readY(f);
  const [next, src] = edited(read, edit, new Rng(seed));
  return mapErr(`seed ${seed} edit ${edit}`, () => agree(y, next, src, seed));
}

/** `one_word`'s write-back: the page read in `format`, its token replaced, written both ways. */
function oneWordCase(seed: bigint, format: number): Agreed {
  const page = pages.page(seed);
  if (!page.ok) fail(page.err);
  const [y, , read] = pages.load(page.value, seed % 4n < 2n);
  const text = pages.source(read, format).replaceAll(pages.TOKEN, pages.EDITED);
  let next: Doc;
  let src: Src;
  switch (format) {
    case 0:
      [next, src] = [fromMarkdownOnto(read, text), { kind: "Markdown", text }];
      break;
    case 1:
      [next, src] = [fromHtmlOnto(read, text), { kind: "Html", text }];
      break;
    default: {
      let v: Json;
      try {
        v = json.parse(text);
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e));
      }
      try {
        next = validate(v);
      } catch (e) {
        if (e instanceof SchemaError) fail(e.toString());
        throw e;
      }
      src = SRC_JSON;
    }
  }
  return mapErr(`one-word page, seed ${seed} format ${format}`, () => agree(y, next, src, seed));
}

const U64 = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n });

/** `prop_assert!(r.is_ok(), "{prefix}{}", r.err().unwrap_or_default())`. */
function propOk(prefix: string, f: () => unknown): void {
  const r = res(f);
  if (!r.ok) throw new Error(`${prefix}${r.err}`);
}

test(
  "written_from_the_write_holds_on_unread_pages",
  async () => {
    await fc.assert(
      fc.property(U64, fc.integer({ min: 0, max: 3 }), (seed, edit) => {
        propOk("", () => unreadCase(seed, edit));
      }),
      { numRuns: cases(192) },
    );
  },
  PROPERTY_MS,
);

test(
  "written_from_the_write_holds_on_damaged_pages",
  async () => {
    await fc.assert(
      fc.property(U64, fc.integer({ min: 0, max: 2 }), (seed, edit) => {
        propOk("damaged page, ", () => builtCase(damagedPage(seed % 2n === 0n), seed, edit));
      }),
      { numRuns: cases(192) },
    );
  },
  PROPERTY_MS,
);

test(
  "written_from_the_write_holds_on_fixed_attr_pages",
  async () => {
    await fc.assert(
      fc.property(U64, fc.integer({ min: 0, max: 2 }), (seed, edit) => {
        propOk("fixed-attr page, ", () => builtCase(fixedPage(seed % 2n === 0n), seed, edit));
      }),
      { numRuns: cases(192) },
    );
  },
  PROPERTY_MS,
);

test(
  "written_from_the_write_holds_on_one_word_pages",
  async () => {
    await fc.assert(
      fc.property(U64, fc.integer({ min: 0, max: 2 }), (seed, format) => {
        propOk("", () => oneWordCase(seed, format));
      }),
      { numRuns: cases(192) },
    );
  },
  PROPERTY_MS,
);

/**
 * Counts cases where each `Written` field appears, plus refusals and class members.
 * Also counts the `sameYjs` hash-map-order branch, which decodes and compares byte-different updates in full.
 */
class Tally {
  cases = 0;
  kept = 0;
  replaced = 0;
  deleted = 0;
  refused = 0;
  class = 0;
  hashmapOrder = 0;

  add(a: Agreed): void {
    this.cases += 1;
    this.class += a.class ? 1 : 0;
    this.hashmapOrder += a.bytes ? 0 : 1;
    if (a.outcome.ok) {
      const w = a.outcome.value;
      this.kept += w.kept.length > 0 ? 1 : 0;
      this.replaced += w.attrsReplaced.length > 0 ? 1 : 0;
      this.deleted += w.deleted.length > 0 ? 1 : 0;
    } else {
      this.refused += 1;
    }
  }

  toString(): string {
    return `Tally { cases: ${this.cases}, kept: ${this.kept}, replaced: ${this.replaced}, deleted: ${this.deleted}, refused: ${this.refused}, class: ${this.class}, hashmap_order: ${this.hashmapOrder} }`;
  }
}

/** The generated cases hold while exercising every part of `Written`, the refusals, and byte-identical updates. */
test(
  "the_generated_cases_name_kept_replaced_and_deleted_blocks_and_refuse",
  () => {
    const t = new Tally();
    const n = BigInt(cases(16));
    // Rust `r.unwrap_or_else(|e| panic!("{e}"))`: a failed case fails the test with its message.
    const add = (f: () => Agreed): void => t.add(unwrap(res(f)));
    for (let seed = 0n; seed < n; seed++) {
      for (let edit = 0; edit < 4; edit++) add(() => unreadCase(seed, edit));
      for (let edit = 0; edit < 3; edit++) {
        add(() => builtCase(damagedPage(seed % 2n === 0n), seed, edit));
        add(() => builtCase(fixedPage(seed % 2n === 0n), seed, edit));
      }
    }
    console.error(t.toString());
    expect(t.kept > 0 && t.replaced > 0 && t.deleted > 0 && t.refused > 0, t.toString()).toBe(true);
    expect(t.hashmapOrder < t.cases, t.toString()).toBe(true);
  },
  PROPERTY_MS,
);

/**
 * Rust `HashMap` maps (`Attrs`, `Any::Map`) iterate in a per-map order selected by `RandomState`.
 * yrs encodes formats in that order. JS objects preserve insertion order.
 * The fixture shuffles entries to match the page.
 */
function hashOrder<T>(entries: [string, T][]): [string, T][] {
  const out = [...entries];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j] as [string, T], out[i] as [string, T]];
  }
  return out;
}

/** A copy of `y` given a paragraph of text with eight formats, the eighth a map of seven keys, values made of `v`. */
function formatted(y: Y.Doc, v: string): [Y.Doc, Y.XmlFragment] {
  const [c, f] = unwrap(res(() => copy(y)));
  const keys = ["k1", "k2", "k3", "k4", "k5", "k6", "k7"];
  const val = (k: string): string => `${k}${v}`;
  const map = Object.fromEntries(hashOrder(keys.map((k): [string, Json] => [k, val(k)])));
  const formats = Object.fromEntries(hashOrder([...keys.map((k): [string, Json] => [k, val(k)]), ["link", map]]));
  c.transact(() => {
    const p = el(f, "paragraph", []);
    run(p).insert(0, "words", formats);
  });
  return [c, f];
}

/**
 * `sameYjs` checks two copies with identical formatted text, whose maps may encode in different `HashMap` orders.
 * It accepts equivalent decoded trees and rejects a copy with different values.
 */
test("updates_differing_in_hashmap_order_are_compared_by_their_decoded_trees", () => {
  const [y] = ydoc(false);
  const [a, b, c] = [formatted(y, "x"), formatted(y, "x"), formatted(y, "z")];
  expect(res(() => sameYjs(a, b))).toEqual({ ok: true, value: false });
  const r = res(() => sameDecoded([update(a[0]), update(c[0])], a[0]));
  expect(!r.ok && r.err.startsWith("the updates decode to different trees"), "other values passed").toBe(true);
});

/**
 * Moving a fixed block recreates it and replaces its stored value.
 * Changing another attr on a block whose status atom has the first fix preserves that fix. Both write paths agree.
 */
test(
  "a_moved_fixed_block_is_named_and_a_block_keeping_its_first_fix_is_not",
  () => {
    const y = fixedPage(false);
    const f = y.getXmlFragment(FRAGMENT);
    const v: JsonObject = readY(f).toJson();
    const content = get(v, "content");
    if (Array.isArray(content) && content.length === 0) throw new Error("removal index (is 0) should be < len (is 0)");
    const moved: Json = Array.isArray(content) ? (content.splice(0, 1)[0] as Json) : null;
    if (Array.isArray(content)) content.push(json.clone(moved));
    let at = 0;
    if (Array.isArray(content)) {
      const i = content.findIndex((b) => get(get(b, "attrs"), "blockId") === "pinline001");
      at = i < 0 ? 0 : i;
    }
    const block = Array.isArray(content) ? content[at] : undefined;
    if (!json.isObject(block)) throw new Error(`no block at ${at}`);
    json.set(objectAt(block, "attrs"), "textAlign", "center");
    const next = validate(v);
    const a = unwrap(res(() => agree(y, next, SRC_JSON, 7n)));
    if (!a.outcome.ok) throw new Error(dbgRefusal(a.outcome.err));
    const w = a.outcome.value;
    const named = w.attrsReplaced.map((r) => [r.id, r.attr]);
    expect(named, dbgWritten(w)).toEqual([["pprobe0001", "textAlign"]]);
  },
  CASE_MS,
);

// --- The class, pinned ---

/**
 * Case `edit` of unread page `seed`: the write-derived `Written` (checked by `agree`, in the class), the oracle's
 * on a copy, and what the raw scan says of the oracle's.
 */
function pinned(seed: bigint, edit: number): [Written, Written, Res<void>] {
  const a = unwrap(res(() => unreadCase(seed, edit)));
  expect(a.class, `seed ${seed} edit ${edit} is no longer in the class`).toBe(true);
  const pg = unwrap(res(() => unread.page(seed, 0xdeadn)));
  const rng = new Rng(seed ^ 0xbeefn);
  const next = edit === 3 ? opsEdit(pg.read, rng) : edited(pg.read.doc, edit, rng)[0];
  const before = unwrap(res(() => Before.of(pg.y)));
  const [y, f] = unwrap(res(() => copy(pg.y)));
  let wanted: Outcome;
  seedNewBlockIds(seed);
  try {
    wanted = outcome(() => writeYCheckedByReading(f, next, WriteSource.Json));
  } finally {
    seedNewBlockIds(undefined);
  }
  if (!wanted.ok) throw new Error(dbgRefusal(wanted.err));
  const want = wanted.value;
  const after = unwrap(res(() => scan(y)));
  const oracle = res(() => truth(want, before, after, ids(next.root())));
  if (!a.outcome.ok) throw new Error(dbgRefusal(a.outcome.err));
  return [a.outcome.value, want, oracle];
}

function keptIds(w: Written): Set<string> {
  return new Set(w.kept.map((k) => k.id));
}

/** `s.split_once(pat).unwrap_or_default()`. */
function splitOnce(s: string, pat: string): [string, string] {
  const at = s.indexOf(pat);
  return at < 0 ? ["", ""] : [s.slice(0, at), s.slice(at + pat.length)];
}

/**
 * This case verifies `deleted` never lists ids still on the page.
 * Block ops drop b21's first paragraph, but the read omits holder b12 while b18-b20 remain inside.
 * The write keeps those ids, and `truth()` rejects their deletion by the oracle.
 */
test(
  "holders_inside_a_holder_the_fit_leaves_out_are_kept_not_deleted",
  () => {
    const [got, want, oracle] = pinned(5_063_972_783_512_011_329n, 3);
    const e = oracle.ok ? "" : oracle.err;
    const [listed, rest] = splitOnce(e, ", but the page lost ");
    const lost = rest.split("\n")[0] ?? "";
    expect(listed.startsWith("deleted ["), `truth() did not reject the oracle's deleted: ${JSON.stringify(e)}`).toBe(
      true,
    );
    const nested = ["b0000018x", "b0000019x", "b0000020x"];
    const kept = keptIds(got);
    for (const id of nested) {
      expect(listed.includes(id) && !lost.includes(id), `the oracle's deleted ${id} is not on the page: ${e}`).toBe(
        true,
      );
      expect(kept.has(id) && !got.deleted.includes(id), `${id}: ${dbgWritten(got)}`).toBe(true);
      expect(want.deleted.includes(id) && !keptIds(want).has(id), `${id}: ${dbgWritten(want)}`).toBe(true);
    }
    expect(kept.has("b0000012x") && keptIds(want).has("b0000012x"), dbgWritten(got)).toBe(true);
  },
  CASE_MS,
);

/**
 * A JSON edit reduces listItem b56 to holder panel b54. The post-write read omits b54.
 * The write lists what it kept inside; the oracle stops at b54, and nothing is deleted.
 */
test(
  "everything_kept_inside_a_holder_the_fit_leaves_out_is_listed",
  () => {
    const [got, want, oracle] = pinned(9n, 0);
    expect(!oracle.ok && oracle.err.includes("fresh ids"), "the oracle's Written passes the raw scan").toBe(true);
    const walked = new Set(["b0000057x", "b0000056x", "b0000054x"]);
    expect(keptIds(want), dbgWritten(want)).toEqual(walked);
    const insideIds = ["b0000053x", "b0000041x", "b0000011x", "fut000002", "lcb000001", "fut000000"];
    const kept = keptIds(got);
    expect([...walked, ...insideIds].every((id) => kept.has(id)), dbgWritten(got)).toBe(true);
    expect(got.deleted.length === 0 && want.deleted.length === 0, dbgWritten(got)).toBe(true);
  },
  CASE_MS,
);

function whyOf(w: Written): KeptWhy | undefined {
  return w.kept.find((k) => k.id === "b0000008x")?.why;
}

/**
 * The write reduces paragraph b8 of page `seed`. The post-write read omits b8.
 * The stored page shows b8 with an unreadable inline element.
 * The oracle says `UnreadBlock`; the write says `UnreadInline`.
 */
function textblockWitness(seed: bigint, edit: number): void {
  const [got, want, oracle] = pinned(seed, edit);
  expect(oracle.ok, oracle.ok ? "Ok(())" : `Err(${JSON.stringify(oracle.err)})`).toBe(true);
  expect([whyOf(got), whyOf(want)], dbgWritten(got)).toEqual([KeptWhy.UnreadInline, KeptWhy.UnreadBlock]);
  const pg = unwrap(res(() => unread.page(seed, 0xdeadn)));
  const before = res(() => Before.of(pg.y));
  expect(before.ok && before.value.unreadInline.has("b0000008x"), `seed ${seed}`).toBe(true);
}

test(
  "seed_555_json_a_textblock_the_fit_leaves_out_is_kept_for_its_unread_inline",
  () => {
    textblockWitness(555n, 0);
  },
  CASE_MS,
);

test(
  "seed_16654938496673106127_ops_a_textblock_the_fit_leaves_out_is_kept_for_its_unread_inline",
  () => {
    textblockWitness(16_654_938_496_673_106_127n, 3);
  },
  CASE_MS,
);

/** `Written { kept: [Kept { id, why }], ..Written::default() }`. */
function label(id: string, why: KeptWhy): Written {
  const w = Written.default();
  w.kept = [{ id, why }];
  return w;
}

/**
 * Mutation: a plain-text paragraph the write deleted, labelled `UnreadInline` against the oracle's `UnreadBlock`, fails
 * the reason check; paragraph pbad000001, which holds an entityLink without its required kind, passes it.
 */
test(
  "unread_inline_is_excused_only_for_a_textblock_the_stored_page_shows_holding_an_unread_element",
  () => {
    const y = damagedPage(false);
    const before = unwrap(res(() => Before.of(y)));
    const f = y.getXmlFragment(FRAGMENT);
    const v: JsonObject = readY(f).toJson();
    const content = get(v, "content");
    if (Array.isArray(content)) {
      const keep = content.filter((b) => get(get(b, "attrs"), "blockId") !== "p1aaaaaaaa");
      content.splice(0, content.length, ...keep);
    }
    const next = validate(v);
    const a = unwrap(res(() => agree(y, next, SRC_JSON, 3n)));
    if (!a.outcome.ok) throw new Error(dbgRefusal(a.outcome.err));
    const w = a.outcome.value;
    expect(w.deleted, dbgWritten(w)).toEqual(["p1aaaaaaaa"]);
    const forged = (id: string): Res<void> => {
      const ws = new Set([id]);
      const [got, want] = [label(id, KeptWhy.UnreadInline), label(id, KeptWhy.UnreadBlock)];
      return res(() => coversOracle(got, want, [before, []], ws));
    };
    const plain = forged("p1aaaaaaaa");
    expect(!plain.ok && plain.err.includes("kept as UnreadInline"), "the plain paragraph passed").toBe(true);
    const held = forged("pbad000001");
    expect(held.ok, JSON.stringify(held)).toBe(true);
  },
  CASE_MS,
);

/**
 * Mutation: a JSON write drops p1aaaaaaaa and p2aaaaaaaa, and its `Written`, deleting both, passes the raw scan;
 * with p2aaaaaaaa taken out of its `deleted`, it fails it.
 */
test(
  "a_written_whose_deleted_omits_an_id_the_page_lost_fails_the_raw_scan",
  () => {
    const y = damagedPage(false);
    const before = unwrap(res(() => Before.of(y)));
    const next = without(y, ["p1aaaaaaaa", "p2aaaaaaaa"]);
    const c = unwrap(res(() => copy(y)));
    const o = writeSeeded(c, next, SRC_JSON, 4n);
    if (!o.ok) throw new Error(dbgRefusal(o.err));
    const w = o.value;
    expect(w.deleted, dbgWritten(w)).toEqual(["p1aaaaaaaa", "p2aaaaaaaa"]);
    const after = unwrap(res(() => scan(c[0])));
    const check = (x: Written): Res<void> => res(() => truth(x, before, after, ids(next.root())));
    expect(check(w).ok, JSON.stringify(check(w))).toBe(true);
    const forgedW = w;
    forgedW.deleted = forgedW.deleted.filter((d) => d !== "p2aaaaaaaa");
    const lost = 'deleted ["p1aaaaaaaa"], but the page lost ["p1aaaaaaaa", "p2aaaaaaaa"]';
    const r = check(forgedW);
    expect(!r.ok && r.err.startsWith(lost), JSON.stringify(r)).toBe(true);
  },
  CASE_MS,
);

/** The read of page `y` without its top-level blocks `dropped`. */
function without(y: Y.Doc, dropped: readonly string[]): Doc {
  const f = y.getXmlFragment(FRAGMENT);
  const v: JsonObject = readY(f).toJson();
  const keep = (b: Json): boolean => !dropped.some((d) => get(get(b, "attrs"), "blockId") === d);
  const content = get(v, "content");
  if (Array.isArray(content)) content.splice(0, content.length, ...content.filter(keep));
  return validate(v);
}

// --- An unknown element holding blocks with stored ids ---

const OUTER = ["fut0000001", "fut0000002"];
const INNER = ["pinner0001", "qinner0001", "pinner0002", "pinner0003"];

/**
 * Unknown fut0000001 (a formatted paragraph, a blockquote with a paragraph) and fut0000002, inside blockquote
 * qouter0001, hold blocks with stored ids (`INNER`), between plain paragraphs.
 */
function unknownHolderPage(): Y.Doc {
  const [y, f] = ydoc(false);
  y.transact(() => {
    para(f, [["blockId", "pouter0001"]], "alpha before");
    const u = el(f, "futureBlock", [
      ["blockId", "fut0000001"],
      ["flavor", "newer"],
    ]);
    const p = para(
      u,
      [
        ["blockId", "pinner0001"],
        ["textAlign", "center"],
      ],
      "inner ",
    );
    const formats = { bold: true, link: { href: "https://a.example" } };
    run(p).insert(0, "formatted words", formats);
    const q = el(u, "blockquote", [["blockId", "qinner0001"]]);
    para(q, [["blockId", "pinner0002"]], "deeper words");
    const quote = el(f, "blockquote", [["blockId", "qouter0001"]]);
    para(quote, [["blockId", "pquote0001"]], "gamma quoted");
    const u2 = el(quote, "futureBlock", [["blockId", "fut0000002"]]);
    para(u2, [["blockId", "pinner0003"]], "held words");
    para(f, [["blockId", "pouter0002"]], "omega after");
  });
  return y;
}

/**
 * Markdown and HTML edits touch a word in the page's read, which omits both unknown elements.
 * A JSON write drops pouter0001 and the blockquote around fut0000002.
 */
function unknownWrites(y: Y.Doc): [Doc, Src][] {
  const f = y.getXmlFragment(FRAGMENT);
  const read = readY(f);
  const text = replaceFirst(md(read), "alpha", "edited");
  const html = replaceFirst(toHtml(read, HtmlOpts.default()), "omega", "edited");
  const jsonWrite = without(y, ["pouter0001", "qouter0001"]);
  const mdWrite: [Doc, Src] = [fromMarkdownOnto(read, text), { kind: "Markdown", text }];
  return [mdWrite, [fromHtmlOnto(read, html), { kind: "Html", text: html }], [jsonWrite, SRC_JSON]];
}

/** The element storing block id `id`, any depth. */
function byStoredId(y: Y.Doc, id: string): Y.XmlElement | undefined {
  const f = y.getXmlFragment(FRAGMENT);
  const stack = childElements(f);
  for (let e = stack.pop(); e !== undefined; e = stack.pop()) {
    if (storedId(e) === id) return e;
    stack.push(...childElements(e));
  }
  return undefined;
}

/** The element storing `id`: its XML string and its tree in full (item ids, tags, attributes, formatted text). */
function subtree(y: Y.Doc, id: string): [string, string[]] | undefined {
  const e = byStoredId(y, id);
  if (e === undefined) return undefined;
  const s = new Snapshot();
  s.walk([e]);
  return [e.toString(), s.lines];
}

/** Counts the changes any transaction makes inside the elements storing `ids`. */
function watch(y: Y.Doc, idsWatched: readonly string[]): { hits: number } {
  const counter = { hits: 0 };
  for (const id of idsWatched) {
    const e = byStoredId(y, id);
    if (e === undefined) continue;
    e.observeDeep(() => {
      counter.hits += 1;
    });
  }
  return counter;
}

/**
 * Write `next` using `agree`, then write it once more on a watched copy.
 * `OUTER` elements must stay unchanged in XML, tree and events. Listing an `INNER` id in `Written` fails the raw scan.
 */
function keptWhole(y: Y.Doc, [next, src]: [Doc, Src], seed: bigint): Written {
  const agreed = unwrap(res(() => agree(y, next, src, seed)));
  const before = unwrap(res(() => Before.of(y)));
  const c = unwrap(res(() => copy(y)));
  const trees = OUTER.map((id) => subtree(c[0], id));
  const hits = watch(c[0], OUTER);
  const o = writeSeeded(c, next, src, seed);
  if (!o.ok) throw new Error(dbgRefusal(o.err));
  const w = o.value;
  expect(outcomeEq(o, agreed.outcome), "the watched write differs").toBe(true);
  const now = OUTER.map((id) => subtree(c[0], id));
  expect(
    trees.every((t) => t !== undefined) && JSON.stringify(trees) === JSON.stringify(now),
    `${JSON.stringify(trees, null, 1)}\n${JSON.stringify(now, null, 1)}`,
  ).toBe(true);
  expect(hits.hits, `the write changed something inside ${dbgList(OUTER)}`).toBe(0);
  const after = unwrap(res(() => scan(c[0])));
  const forgedW = cloneWritten(w);
  forgedW.kept.push({ id: INNER[2] as string, why: KeptWhy.UnreadBlock });
  const r = res(() => truth(forgedW, before, after, ids(next.root())));
  expect(!r.ok && r.err.includes("inside a kept unknown element"), "a listed inner id passed the raw scan").toBe(true);
  return w;
}

/**
 * Ruled: an unknown element's kept entry covers all inside it. Every agent write leaves fut0000001 and fut0000002
 * byte for byte, keeps both as Unknown, and neither lists nor deletes an id stored inside them.
 */
test(
  "an_unknown_element_is_kept_whole_and_the_ids_inside_it_are_neither_listed_nor_deleted",
  () => {
    const y = unknownHolderPage();
    expect(unknown("futureBlock"), "futureBlock is in the schema").toBe(true);
    const f = y.getXmlFragment(FRAGMENT);
    const read = ids(readY(f).root());
    expect(
      [...OUTER, ...INNER].every((id) => !read.has(id)),
      `the read holds an unknown element: ${dbgSet(read)}`,
    ).toBe(true);
    const deleted: string[][] = [];
    unknownWrites(y).forEach((write, i) => {
      const w = keptWhole(y, write, BigInt(i + 1));
      const unknownIds = w.kept.filter((k) => k.why === KeptWhy.Unknown).map((k) => k.id);
      expect(unknownIds, dbgWritten(w)).toEqual(OUTER);
      const named = (id: string): boolean => w.kept.some((k) => k.id === id) || w.deleted.includes(id);
      expect(!INNER.some(named), dbgWritten(w)).toBe(true);
      deleted.push(w.deleted);
    });
    expect(deleted).toEqual([[], [], ["pouter0001", "pquote0001"]]);
  },
  CASE_MS,
);
