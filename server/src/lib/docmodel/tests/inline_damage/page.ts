// Plants unread inline elements between text runs in Yjs pages, using any JSON tree and known or unknown node types.
// Tests inspect each element's item and string, and each textblock as a line containing `[tag]` tokens.
import * as Y from "yjs";
import {
  type Doc,
  FRAGMENT,
  type Json,
  type JsonObject,
  UnreadInline,
  type WriteSource,
  checkUnreadInline,
  validate,
  writeY,
  writeYChecked,
} from "../../index.ts";
import * as json from "../../json.ts";

/** Tags planted as unread inline elements: an unknown type and atoms missing a required attr. */
export const UNREAD = ["futureInline", "entityLink", "date"] as const;

/** A failed assertion: throws `msg`. */
export function assert(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** `assert_eq!`: deep equality, both sides in the message. */
export function assertEq<T>(got: T, want: T, msg = ""): void {
  if (!Bun.deepEquals(got, want, true)) {
    throw new Error(`${msg}${msg === "" ? "" : "\n"}assertion failed: left == right\n left: ${show(got)}\nright: ${show(want)}`);
  }
}

function show(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** Rust `str::replace`: every non-overlapping `from`, literally. */
export function replaceAll(s: string, from: string, to: string): string {
  return s.split(from).join(to);
}

/** Rust `str::replacen(from, to, n)`, literally. */
export function replacen(s: string, from: string, to: string, n: number): string {
  let out = "";
  let rest = s;
  for (let k = 0; k < n; k++) {
    const at = rest.indexOf(from);
    if (at < 0) break;
    out += rest.slice(0, at) + to;
    rest = rest.slice(at + from.length);
  }
  return out + rest;
}

/** Rust `s.matches(pat).count()`. */
export function count(s: string, pat: string): number {
  return s.split(pat).length - 1;
}

/** Byte equality of two encodings. */
export function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * A fresh Yjs page. yrs pages were built with `OffsetKind::Utf16` or `OffsetKind::Bytes`; yjs counts UTF-16 units
 * only, and these tests feed no index to Yjs, so both kinds build the same page here.
 */
export function ydoc(utf16: boolean): [Y.Doc, Y.XmlFragment] {
  void utf16;
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  return [y, frag];
}

/** A Yjs page holding `doc` (`{"type": "doc", "content": [...]}`) exactly as written. */
export function page(doc: Json, utf16: boolean): [Y.Doc, Y.XmlFragment] {
  const [y, frag] = ydoc(utf16);
  y.transact(() => plant(frag, content(doc)));
  return [y, frag];
}

function content(n: Json): Json[] {
  const o = json.asObject(n);
  return (o === undefined ? undefined : json.asArray(json.get(o, "content"))) ?? [];
}

function field(n: Json, key: string): Json | undefined {
  const o = json.asObject(n);
  return o === undefined ? undefined : json.get(o, key);
}

/** Elements named by type with their non-null attrs; each run of text nodes one `XmlText` (marks as formatting). */
export function plant(parent: Y.XmlFragment, nodes: Json[]): void {
  const run: DeltaOp[] = [];
  for (const n of nodes) {
    if (field(n, "type") === "text") {
      run.push(text(n));
      continue;
    }
    flush(parent, run);
    const el = new Y.XmlElement(json.asStr(field(n, "type")) ?? "");
    parent.push([el]);
    const attrs = json.asObject(field(n, "attrs"));
    if (attrs !== undefined) {
      for (const [k, v] of json.entries(attrs)) {
        if (v === null) continue;
        el.setAttribute(k, any(v) as string);
      }
    }
    plant(el, content(n));
  }
  flush(parent, run);
}

/** `Any::from_json(v.to_string())`: the value as Yjs stores it (a `JsonFloat` as its plain number). */
export function any(v: Json): unknown {
  if (json.isNumber(v)) return json.asF64(v);
  if (Array.isArray(v)) return v.map(any);
  if (json.isObject(v)) {
    const out: { [k: string]: unknown } = {};
    for (const [k, x] of json.entries(v)) Object.defineProperty(out, k, { value: any(x), writable: true, enumerable: true, configurable: true });
    return out;
  }
  return v;
}

interface DeltaOp {
  insert: string;
  attributes?: { [mark: string]: unknown };
}

function text(n: Json): DeltaOp {
  const marks = json.asArray(field(n, "marks")) ?? [];
  const attrs: { [mark: string]: unknown } = {};
  let some = false;
  for (const m of marks) {
    const name = json.asStr(field(m, "type")) ?? "";
    Object.defineProperty(attrs, name, { value: any(field(m, "attrs") ?? {}), writable: true, enumerable: true, configurable: true });
    some = true;
  }
  const insert = json.asStr(field(n, "text")) ?? "";
  return some ? { insert, attributes: attrs } : { insert };
}

function flush(parent: Y.XmlFragment, run: DeltaOp[]): void {
  if (run.length > 0) {
    const delta = run.splice(0, run.length);
    const t = new Y.XmlText();
    parent.push([t]);
    t.applyDelta(delta);
  }
}

/** A Yjs item id as plain data. */
export interface ItemId {
  client: number;
  clock: number;
}

/** One planted element as stored: its Yjs item, its XML string (attrs and content) and its textblock's id. */
export interface Seen {
  item: ItemId;
  xml: string;
  block: string | undefined;
}

/** Every element with a tag in `UNREAD`, in document order. */
export function unread(y: Y.Doc, frag: Y.XmlFragment): Seen[] {
  void y;
  const out: Seen[] = [];
  walk(frag, undefined, out);
  return out;
}

function walk(parent: Y.XmlFragment, block: string | undefined, out: Seen[]): void {
  for (const c of parent.toArray()) {
    if (!(c instanceof Y.XmlElement)) continue;
    if ((UNREAD as readonly string[]).includes(c.nodeName)) {
      out.push({ item: itemOf(c), xml: c.toString(), block });
      continue;
    }
    const id = attrString(c, "blockId");
    walk(c, id ?? block, out);
  }
}

/** `get_attribute(..).map(|v| v.to_string(txn))`. */
export function attrString(e: Y.XmlElement, name: string): string | undefined {
  const v: unknown = e.getAttribute(name);
  if (v === undefined) return undefined;
  return typeof v === "string" ? v : JSON.stringify(v);
}

export function itemOf(e: Y.XmlElement | Y.XmlText): ItemId {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- yjs internal: the item an XML type sits on
  const item = e._item;
  if (item === null) throw new Error("an element is never a root");
  return { client: item.id.client, clock: item.id.clock };
}

/** The textblock stored under `id` as one line: text runs as their text, elements as `[tag]`. */
export function line(y: Y.Doc, frag: Y.XmlFragment, id: string): string | undefined {
  void y;
  const el = find(frag, id);
  if (el === undefined) return undefined;
  const out: string[] = [];
  for (const c of el.toArray()) {
    if (c instanceof Y.XmlText) {
      for (const d of c.toDelta() as { insert: unknown }[]) {
        if (typeof d.insert === "string") out.push(d.insert);
      }
    } else if (c instanceof Y.XmlElement) {
      out.push(`[${c.nodeName}]`);
    }
  }
  return out.join("");
}

function find(parent: Y.XmlFragment, id: string): Y.XmlElement | undefined {
  for (const c of parent.toArray()) {
    if (!(c instanceof Y.XmlElement)) continue;
    if (attrString(c, "blockId") === id) return c;
    const hit = find(c, id);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** The whole state (state vector, update), to tell "nothing written" apart. */
export class State {
  constructor(
    readonly sv: Uint8Array,
    readonly update: Uint8Array,
  ) {}

  eq(o: State): boolean {
    return bytesEq(this.sv, o.sv) && bytesEq(this.update, o.update);
  }
}

export function state(y: Y.Doc): State {
  return new State(Y.encodeStateVector(y), Y.encodeStateAsUpdate(y));
}

/** Runs `f`; an `UnreadInline` it throws is returned, anything else propagates. */
export function attempt(f: () => void): UnreadInline | undefined {
  try {
    f();
    return undefined;
  } catch (e) {
    if (e instanceof UnreadInline) return e;
    throw e;
  }
}

/** `Result<(), UnreadInline>` equality (`UnreadInline` derives `PartialEq`). */
export function sameRefusal(a: UnreadInline | undefined, b: UnreadInline | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return Bun.deepEquals(a.toJSON(), b.toJSON(), true);
}

/**
 * Mirrors a whole-page write through `writeYChecked`; the check must agree with its result.
 * Returns the refusal (Rust `Err`) or `undefined` when the write succeeds (Rust `Ok`).
 */
export function save(y: Y.Doc, frag: Y.XmlFragment, next: Doc, source: WriteSource): UnreadInline | undefined {
  let done: UnreadInline | undefined;
  y.transact(() => {
    const alone = attempt(() => checkUnreadInline(frag, next, source));
    done = attempt(() => {
      writeYChecked(frag, next, source);
    });
    if (!sameRefusal(alone, done)) {
      throw new Error(
        `check_unread_inline and write_y_checked disagree\n left: ${show(alone?.toJSON())}\nright: ${show(done?.toJSON())}`,
      );
    }
  });
  return done;
}

/** `save(..).unwrap_or_else(|e| panic!("{label}{e}"))`. */
export function saved(err: UnreadInline | undefined, label = ""): void {
  if (err !== undefined) throw new Error(`${label}${err.toString()}`);
}

/** The two-call form: the check, then plain `writeY` when it passes. */
export function savePlain(y: Y.Doc, frag: Y.XmlFragment, next: Doc, source: WriteSource): UnreadInline | undefined {
  let err: UnreadInline | undefined;
  y.transact(() => {
    err = attempt(() => checkUnreadInline(frag, next, source));
    if (err !== undefined) return;
    writeY(frag, next);
  });
  return err;
}

/** `doc` with the first `from` in the text of block `id` replaced by `to` (strictly validated). */
export function edit(doc: Doc, id: string, from: string, to: string): Doc {
  const v = doc.toJson();
  const done = editNode(v, id, from, to);
  assert(done, `\`${from}\` not in block ${id}`);
  return strict(v, "edited doc invalid: ");
}

function strict(v: Json, label: string): Doc {
  try {
    return validate(v);
  } catch (e) {
    throw new Error(`${label}${String(e)}`, { cause: e });
  }
}

function editNode(n: Json, id: string, from: string, to: string): boolean {
  const mine = nId(n) === id;
  const o = json.asObject(n);
  const kids = o === undefined ? undefined : json.asArray(json.get(o, "content"));
  if (kids === undefined) return false;
  if (!mine) return kids.some((c) => editNode(c, id, from, to));
  for (const k of kids) {
    const t = json.asStr(field(k, "text"));
    if (t === undefined || !t.includes(from)) continue;
    json.set(k as JsonObject, "text", replacen(t, from, to, 1));
    return true;
  }
  return false;
}

function nId(n: Json): string | undefined {
  const attrs = field(n, "attrs");
  return attrs === undefined ? undefined : json.asStr(field(attrs, "blockId"));
}

/** `doc` without the block `id` (at any depth). */
export function without(doc: Doc, id: string): Doc {
  const v = doc.toJson();
  dropNode(v, id);
  return strict(v, `doc without ${id} invalid: `);
}

function dropNode(n: Json, id: string): void {
  const o = json.asObject(n);
  const kids = o === undefined ? undefined : json.asArray(json.get(o, "content"));
  if (kids === undefined) return;
  const keep = kids.filter((c) => nId(c) !== id);
  kids.splice(0, kids.length, ...keep);
  for (const c of kids) dropNode(c, id);
}
