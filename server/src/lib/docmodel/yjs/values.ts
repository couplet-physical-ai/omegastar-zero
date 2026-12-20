// Yjs values as the reader sees them: item ids, derived ids, JSON attributes and marks from text formatting.
// The final helpers, `xmlChildren`, `textDiff` and `attributes`, match how yrs 0.28 reads these values.
// Every reader therefore sees the values the Rust server saw.
import * as Y from "yjs";
import { derivedBlockId } from "../ids.ts";
import * as json from "../json.ts";
import { JsonFloat } from "../json.ts";
import type { Json, JsonObject, RawInt } from "../json.ts";
import { Mark } from "../model.ts";

/** The first item of a Yjs type's sequence (yjs internal `_start`): reads walk the items as yrs does. */
function startOf<T>(t: Y.AbstractType<T>): Y.Item | null {
  return t["_start"];
}

/** A Yjs type's map entries (yjs internal `_map`): attribute key → its latest item. */
function mapOf<T>(t: Y.AbstractType<T>): Map<string, Y.Item> {
  return t["_map"];
}

/** One child of an XML fragment or element as yrs reads it (`XmlOut`): an element, a text run or a fragment. */
export type XmlOut = Y.XmlElement | Y.XmlText | Y.XmlFragment;

/** Text formatting attributes (yrs `Attrs`): attribute key → Yjs value. */
export type Attrs = Map<string, unknown>;

/** One chunk of a text's delta (yrs `Diff`): a string run, an embed or an embedded type, with its formatting. */
export interface Diff {
  insert: unknown;
  attributes: Attrs | undefined;
}

/** The element's Yjs item id (root types have none: they read as client 0, clock 0). */
export function itemId<T>(el: Y.AbstractType<T>): Y.ID {
  return el["_item"]?.id ?? Y.createID(0, 0);
}

/** A Yjs id as a map key (yrs `ID` is hashable; a `Y.ID` is an object). */
export function idKey(id: Y.ID): string {
  return `${id.client}:${id.clock}`;
}

/** `idKey(itemId(el))`. */
export function itemKey<T>(el: Y.AbstractType<T>): string {
  return idKey(itemId(el));
}

/** True when two Yjs ids are equal (yrs `ID == ID`). */
export function sameId(a: Y.ID | undefined, b: Y.ID | undefined): boolean {
  return a !== undefined && b !== undefined && a.client === b.client && a.clock === b.clock;
}

/** A block id derived from the element's Yjs item id. */
export function itemBlockId<T>(el: Y.AbstractType<T>): string {
  const id = itemId(el);
  return derivedBlockId(BigInt(id.client), id.clock);
}

/** Text formatting attributes → marks. `name--hash` keys (overlapping marks) map back to `name`. */
export function marksOf(attrs: Attrs | Readonly<Record<string, unknown>>): Mark[] {
  const list: [string, unknown][] =
    attrs instanceof Map ? [...attrs.entries()] : Object.keys(attrs).map((k) => [k, attrs[k]]);
  // yrs iterates a `HashMap` here (no order); sorting the keys first keeps the result deterministic.
  list.sort((a, b) => json.cmpStr(a[0], b[0]));
  const marks: Mark[] = [];
  for (const [k, v] of list) {
    if (k === "ychange") continue;
    const j = outToJson(v);
    marks.push(new Mark(markName(k), json.isObject(j) ? j : {}));
  }
  marks.sort((a, b) => json.cmpStr(a.type, b.type));
  return marks;
}

const HASH_CHAR = /^[A-Za-z0-9+/=]{8}$/u;

/** y-prosemirror's `yattr2markname`: strips a `--` + 8 base64 characters suffix. */
export function markName(key: string): string {
  // The suffix is ASCII, so its last 10 UTF-16 units are its last 10 bytes; more units before it means more bytes.
  const n = key.length;
  const hashed = n > 10 && key.slice(n - 10, n - 8) === "--" && HASH_CHAR.test(key.slice(n - 8));
  return hashed ? key.slice(0, n - 10) : key;
}

/** Most nested arrays and maps a value may have and still read (the schema's deepest, `integerArray`, has one). */
const MAX_VALUE_NESTING = 8;

/** True for a value yrs reads as a shared type (or a subdocument): it has no JSON. */
function isShared(v: unknown): boolean {
  return v instanceof Y.AbstractType || v instanceof Y.Doc;
}

/**
 * A Yjs value as JSON; shared types, `undefined` and values nested past `MAX_VALUE_NESTING` have none. Numbers read
 * as serde serializes yrs `Any`: whole values within i64 as integers, the rest as floats, non-finite ones as null.
 */
export function outToJson(v: unknown): Json | undefined {
  if (v === undefined || isShared(v)) return undefined;
  if (!shallow(v)) return undefined;
  return anyToJson(v);
}

/** True when `a` nests at most `MAX_VALUE_NESTING` arrays and maps (a heap stack: no recursion). */
function shallow(a: unknown): boolean {
  const stack: [unknown, number][] = [[a, 0]];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [v, above] = top;
    const kids = anyKids(v);
    if (kids === undefined) continue;
    if (above >= MAX_VALUE_NESTING) return false;
    for (const k of kids) stack.push([k, above + 1]);
  }
  return true;
}

/** The values inside an array or map value (`undefined` for a scalar or bytes). */
function anyKids(v: unknown): unknown[] | undefined {
  if (Array.isArray(v)) return v;
  if (isMapValue(v)) return Object.keys(v).map((k) => v[k]);
  return undefined;
}

function isMapValue(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !(v instanceof Uint8Array) && !Array.isArray(v);
}

/** 2^63: whole floats up to it read as i64 (`as_i64` saturates, and `i64::MAX as f64` is 2^63). */
const I64_EDGE = 9_223_372_036_854_775_808;
/** 2^53: integers beyond it keep their exact digits as raw JSON (`RawInt`). */
const SAFE_EDGE = 9_007_199_254_740_992;

/** serde of a yrs `Any` (yrs `Any` `Serialize` into `serde_json::Value`). */
function anyToJson(v: unknown): Json {
  if (v === null || v === undefined) return null;
  switch (typeof v) {
    case "boolean":
    case "string":
      return v;
    case "number":
      return numberToJson(v);
    case "bigint":
      return intToJson(BigInt.asIntN(64, v));
    default:
      break;
  }
  if (v instanceof Uint8Array) return Array.from(v);
  if (Array.isArray(v)) return v.map(anyToJson);
  if (isMapValue(v)) {
    const out: JsonObject = {};
    for (const k of Object.keys(v)) json.set(out, k, anyToJson(v[k]));
    return out;
  }
  return null;
}

/**
 * yrs `Number` → serde: lossless as i64 first (whole values in [-2^63, 2^63], 2^63 saturating to `i64::MAX`), else
 * f64 (a float; non-finite: null, as `serde_json::Value::from(f64)` gives).
 */
function numberToJson(n: number): Json {
  if (!Number.isFinite(n)) return null;
  if (!Number.isInteger(n)) return n;
  if (n < -I64_EDGE || n > I64_EDGE) return new JsonFloat(n);
  if (Math.abs(n) <= SAFE_EDGE) return json.fromInt(n);
  return intToJson(n === I64_EDGE ? 9_223_372_036_854_775_807n : BigInt(n));
}

/** An i64 as a serde integer: a number up to 2^53, else its exact digits (`RawInt`). */
function intToJson(b: bigint): Json {
  if (b >= -BigInt(SAFE_EDGE) && b <= BigInt(SAFE_EDGE)) return json.fromInt(Number(b));
  return JSON.rawJSON(b.toString()) as RawInt;
}

/**
 * Visible XML children in item order, ending at the first value that is not an XML element, text or fragment.
 * Stopping values include maps, XML hooks, plain text and primitives.
 */
export function xmlChildren(parent: Y.XmlFragment): XmlOut[] {
  const out: XmlOut[] = [];
  for (let n = startOf(parent); n !== null; n = n.right) {
    if (!n.countable || n.deleted) continue;
    if (!(n.content instanceof Y.ContentType)) return out;
    const t = n.content.type;
    if (t instanceof Y.XmlElement || t instanceof Y.XmlText || t instanceof Y.XmlFragment) {
      out.push(t);
    } else {
      return out;
    }
  }
  return out;
}

/** The elements among `xmlChildren(parent)`. */
export function xmlElements(parent: Y.XmlFragment): Y.XmlElement[] {
  const out: Y.XmlElement[] = [];
  for (const c of xmlChildren(parent)) if (c instanceof Y.XmlElement) out.push(c);
  return out;
}

/**
 * The delta of `t` as returned by yrs `Text::diff`. Visible strings join until a format change or embed.
 * Each embed is separate. Visible format items apply to content, and `null` removes their key.
 */
export function textDiff(t: Y.Text): Diff[] {
  const ops: Diff[] = [];
  let buf: string[] = [];
  let bufLen = 0;
  const attrs: Attrs = new Map();
  const boxed = (): Attrs | undefined => (attrs.size === 0 ? undefined : new Map(attrs));
  const pack = (): void => {
    if (bufLen > 0) {
      ops.push({ insert: buf.length === 1 ? (buf[0] as string) : buf.join(""), attributes: boxed() });
      buf = [];
      bufLen = 0;
    }
  };
  for (let n = startOf(t); n !== null; n = n.right) {
    if (n.deleted) continue;
    const c = n.content;
    if (c instanceof Y.ContentString) {
      buf.push(c.str);
      bufLen += c.str.length;
    } else if (c instanceof Y.ContentType || c instanceof Y.ContentEmbed) {
      pack();
      ops.push({ insert: c.getContent()[0], attributes: boxed() });
    } else if (c instanceof Y.ContentFormat) {
      pack();
      if (c.value === null) attrs.delete(c.key);
      else attrs.set(c.key, c.value);
    }
  }
  pack();
  return ops;
}

/** Every attribute of `el` with its value, as yrs `attributes` yields them (deleted entries skipped). */
export function attributes<T>(el: Y.AbstractType<T>): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const [k, item] of mapOf(el)) {
    if (!item.deleted) out.push([k, item.content.getContent()[item.length - 1]]);
  }
  return out;
}

/** True when `el` stores attribute `name` (yrs `get_attribute(..).is_some()`, also for a stored `undefined`). */
export function hasAttribute<T>(el: Y.AbstractType<T>, name: string): boolean {
  const item = mapOf(el).get(name);
  return item !== undefined && !item.deleted;
}

/** The stored value of attribute `name` (`undefined` when absent; `hasAttribute` tells a stored `undefined`). */
export function getAttribute<T>(el: Y.AbstractType<T>, name: string): unknown {
  const item = mapOf(el).get(name);
  return item !== undefined && !item.deleted ? item.content.getContent()[item.length - 1] : undefined;
}
