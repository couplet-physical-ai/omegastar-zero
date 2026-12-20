//! JSON exactly as serde_json 1.0.157 wrote and read it.
//!
//! `JSON.stringify` matches serde_json for strings, integers, bools, null, arrays and objects (compact, same
//! escapes), but not for `f64`: Rust writes `1.0`, `1e+21`, `1.5e-7` (zmij's format), JavaScript writes `1`,
//! `1e+21`, `1.5e-7`. Wrap Rust `f64` fields in [`f64`]; `JSON.stringify`, `c.json` and [`jsonText`] then all
//! write serde's text (the marker serializes through `JSON.rawJSON`).
//!
//! A `serde_json::Value` is what `json!` builds and what Rust read upstream bodies into.
//! It keeps object keys in sorted order, because it is a BTreeMap and the crate has no `preserve_order`.
//! It keeps integers as integers and every number with a fraction or exponent as `f64`.
//! [`parseJson`] reads text that way, and the built-in `JSON.parse` parses.
//! Its error texts are lossless-json's, with a position.
//! [`sortKeys`] sorts a `json!`-style object you build by hand.
//!
//! This file imports nothing from the rest of the server, so pure libraries (lib/docmodel) share it.

import { parse as losslessParse } from "lossless-json";
import { serdeF64 } from "./json-float.ts";

/// Byte order of UTF-8 strings, as Rust's `String` `Ord`, which is also `BTreeMap` key order.
export function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/// The part of a Hono context [`json`] needs (kept structural so this file imports nothing).
interface ResponseContext {
  res: { headers: Headers };
}

/// A Rust `f64` on the wire. `JSON.stringify` of it gives the number as JavaScript writes it;
/// [`jsonText`] gives serde_json's text.
export class F64 {
  constructor(readonly value: number) {}

  toJSON(): unknown {
    return JSON.rawJSON(formatF64(this.value));
  }

  /// Arithmetic and comparisons (`+x`, `x < 2`) see the number.
  valueOf(): number {
    return this.value;
  }

  toString(): string {
    return formatF64(this.value);
  }
}

/// Marks `n` as a Rust `f64` field.
export function f64(n: number): F64 {
  return new F64(n);
}

/// serde_json's text of an `f64`: zmij's shortest representation (fixed notation for exponents -5..=15,
/// else `d.ddde+N` / `de-N`), `null` for NaN and infinities.
export function formatF64(n: number): string {
  if (!Number.isFinite(n)) return "null";
  if (n === 0) return Object.is(n, -0) ? "-0.0" : "0.0";
  const sign = n < 0 ? "-" : "";
  // toExponential() without digits gives the shortest digits that round-trip, as ryu does.
  const [mantissa, exp] = Math.abs(n).toExponential().split("e") as [string, string];
  const digits = mantissa.replace(".", "");
  const length = digits.length;
  const kk = Number(exp) + 1; // 10^(kk-1) <= v < 10^kk
  const k = kk - length;
  if (k >= 0 && kk <= 16) return `${sign}${digits}${"0".repeat(k)}.0`;
  if (kk > 0 && kk <= 16) return `${sign}${digits.slice(0, kk)}.${digits.slice(kk)}`;
  if (kk > -5 && kk <= 0) return `${sign}0.${"0".repeat(-kk)}${digits}`;
  const e = kk - 1;
  const exponent = e >= 0 ? `+${e}` : `${e}`;
  if (length === 1) return `${sign}${digits}e${exponent}`;
  return `${sign}${digits[0]}.${digits.slice(1)}e${exponent}`;
}

/// JSON text written verbatim at any depth by [`jsonText`], so also by `json()` answers and json/jsonb parameters.
/// It is serde_json's `RawValue`.
/// The text must already be valid JSON as serde would write it, e.g. from `jsonText` in a blocking task.
export class RawJson {
  constructor(readonly text: string) {}
}

/// A [`RawJson`] of `text`.
export function rawJson(text: string): RawJson {
  return new RawJson(text);
}

/// Compact JSON text as serde_json writes it.
/// It is `JSON.stringify` with [`F64`] values in zmij's format and `bigint` values as integers.
/// `undefined` object fields are left out, as `JSON.stringify` does.
export function jsonText(value: unknown): string {
  return writeJson(value, "") ?? "null";
}

/// [`jsonText`] as `serde_json::to_string_pretty` writes it: two-space indent, `"key": value`, and `[]` / `{}`
/// for empty containers on one line. [`RawJson`] text is written verbatim, as serde_json writes a `RawValue`.
export function jsonTextPretty(value: unknown): string {
  return writeJson(value, "", "") ?? "null";
}

const INTEGER_KEY = /^(?:0|[1-9][0-9]*)$/;
const BOXED = new Set(["[object Number]", "[object String]", "[object Boolean]"]);

/// Whether JavaScript enumerates `key` before the other keys (an array index), out of insertion order.
function isIndexKey(key: string): boolean {
  return INTEGER_KEY.test(key) && Number(key) < 4_294_967_295;
}

/// `JSON.stringify` by hand.
/// An object with an array-index-like key is a map, because a Rust struct never has such a field.
/// It is written in BTreeMap order, since JavaScript would put those keys first.
/// `indent` is the current line's indentation when writing pretty text, `undefined` for compact text.
function writeJson(input: unknown, key: string, indent?: string): string | undefined {
  if (input instanceof RawJson) return input.text;
  let value = input;
  if (value !== null && typeof value === "object" && !JSON.isRawJSON(value)) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") value = (toJSON as (k: string) => unknown).call(value, key);
  }
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      return Number.isFinite(value) ? JSON.stringify(value) : "null";
    case "boolean":
      return value ? "true" : "false";
    case "bigint":
      return value.toString();
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
    default:
      break;
  }
  if (value === null) return "null";
  if (JSON.isRawJSON(value)) return (value as { rawJSON: string }).rawJSON;
  if (BOXED.has(Object.prototype.toString.call(value))) {
    return JSON.stringify(value);
  }
  const inner = indent === undefined ? undefined : `${indent}  `;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) parts.push(writeJson(value[i], String(i), inner) ?? "null");
    return container("[", "]", parts, indent);
  }
  const object = value as Record<string, unknown>;
  let keys = Object.keys(object);
  if (keys.some(isIndexKey)) keys = keys.toSorted(compareUtf8);
  const parts: string[] = [];
  const colon = indent === undefined ? ":" : ": ";
  for (const k of keys) {
    const text = writeJson(object[k], k, inner);
    if (text !== undefined) parts.push(`${JSON.stringify(k)}${colon}${text}`);
  }
  return container("{", "}", parts, indent);
}

/// The text of an array or object from its written members, compact or with serde_json's pretty layout.
function container(open: string, close: string, parts: string[], indent: string | undefined): string {
  if (indent === undefined) return `${open}${parts.join(",")}${close}`;
  if (parts.length === 0) return `${open}${close}`;
  const inner = `${indent}  `;
  return `${open}\n${inner}${parts.join(`,\n${inner}`)}\n${indent}${close}`;
}

/// The number inside a value [`parseJson`] made: a plain number, an [`F64`] or a raw big integer.
export function num(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof F64) return value.value;
  if (value !== null && typeof value === "object" && JSON.isRawJSON(value)) {
    return Number((value as { rawJSON: string }).rawJSON);
  }
  return Number.NaN;
}

/// An object with its keys in BTreeMap order (UTF-8 byte order). Keys that look like array indices still come
/// first in JavaScript objects; serde would sort them as text.
export function sortKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => sortKeys(item)) as T;
  if (value === null || typeof value !== "object" || value instanceof F64 || value instanceof RawJson) return value;
  if (JSON.isRawJSON(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).toSorted(compareUtf8)) {
    // `defineProperty`, so a `__proto__` key stays a key instead of setting the prototype.
    Object.defineProperty(out, key, {
      value: sortKeys((value as Record<string, unknown>)[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out as T;
}

/// A JSON answer with serde_json's text, as axum's `Json(value)`: `content-type: application/json`.
export function jsonResponse(value: unknown, status = 200, headers?: ConstructorParameters<typeof Headers>[0]): Response {
  const out = new Headers(headers);
  out.set("content-type", "application/json");
  return new Response(jsonText(value), { status, headers: out });
}

/// [`jsonResponse`] for a Hono handler: `return json(c, page)`.
export function json(c: ResponseContext, value: unknown, status = 200): Response {
  const response = jsonResponse(value, status);
  c.res.headers.forEach((v, k) => {
    if (!response.headers.has(k)) response.headers.set(k, v);
  });
  return response;
}

/// JSON text read so that writing it back keeps every number byte for byte and every key in its order.
/// A number is `JSON.rawJSON` of its source, except safe integers already in canonical form.
/// For the CLI, which prints what the server sent.
export function parseJsonKeepingNumbers(text: string): unknown {
  return JSON.parse(text, ((_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value === "number" && context?.source !== undefined) {
      return Number.isSafeInteger(value) && String(value) === context.source ? value : JSON.rawJSON(context.source);
    }
    return value;
  }) as never);
}

// Reading.
// The built-in `JSON.parse` does the parsing, and the glue below gives serde_json's `Value` on top of it.
// That is BTreeMap key order, exact u64/i64 and `F64` for float tokens.
// It adds the refusals `JSON.parse` lacks: nesting of 128, lone surrogate escapes and numbers out of range.
// Error texts are the parser's or our own.

/// serde_json's error category (`Error::classify`): `syntax` and `eof` are a 400 for a body, `data` a 422.
export type JsonCategory = "syntax" | "eof" | "data";

/// A JSON error: `message` is `code at line L column C`, or `code` alone when the position is unknown (line 0).
export class JsonError extends SyntaxError {
  constructor(
    readonly code: string,
    readonly line: number,
    readonly column: number,
    readonly category: JsonCategory,
  ) {
    super(line === 0 ? code : `${code} at line ${line} column ${column}`);
    this.name = "JsonError";
  }
}

/// The texts of the refusals this file adds to `JSON.parse`.
const JsonCode = {
  numberOutOfRange: "number does not fit in a 64-bit float",
  loneSurrogate: "unpaired surrogate in a \\u escape",
  recursionLimit: "nested more than 127 levels deep",
} as const;

/// A number as serde_json's parser returns it: an integer that fits u64 (`u64`) or i64 (`i64`), or an `f64`.
/// An integer is a plain number when it is a safe integer and a `bigint` otherwise.
export type ParserNumber = { kind: "u64" | "i64"; value: number | bigint } | { kind: "f64"; value: number };

const U64_MAX = 18_446_744_073_709_551_615n;
const I64_MIN = -9_223_372_036_854_775_808n;
const FLOAT_TOKEN = /[.eE]/;
const SURROGATE_ESCAPE = /\\u[dD][89a-fA-F]/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

/// `serde_json::from_str::<Value>`: keys sorted, integers exact, every `f64` written back as serde writes it,
/// so `JSON.stringify` of the result gives serde's text. `Db` reads `json`/`jsonb` columns this way. Use [`num`]
/// to read a number that may be an [`F64`] or a raw big integer. Throws [`JsonError`] (a `SyntaxError`).
export function parseJson(text: string): unknown {
  const scan = prescan(text);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw parseError(text, error);
  }
  if (scan.marks.length === 0) {
    settled = 0;
    const out = settle(value);
    if (settled === scan.members) return out;
    markDuplicates(out, text);
    return out;
  }
  const patched = settleMarked(value, text, scan);
  if (patched !== REREAD) return patched;
  // Keys `JSON.parse` does not keep in text order (array-index-like or duplicate keys): the reviver reads them.
  const out: unknown = JSON.parse(text, revive as never);
  if (countMembers(out) !== scan.members) markDuplicates(out, text);
  return out;
}

/// On a parsed object whose text repeated a key, the repeated keys as a `Set<string>` (not enumerable).
/// `JSON.parse` keeps the last value of such a key.
/// serde_derive refused a repeated struct field.
export const DUPLICATE_KEYS: unique symbol = Symbol("duplicate keys");

/// `text` with every object key made unique (a NUL and its ordinal appended), so `JSON.parse` keeps every member,
/// in text order (no key looks like an array index any more).
function uniqueKeys(text: string): string {
  let unique = "";
  let from = 0;
  let n = 0;
  for (let i = 0, last = -1; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      last = i = stringEnd(text, i);
      if (i < 0) return text;
    } else if (c === 0x3a) {
      unique += `${text.slice(from, last)}\\u0000${n++}`;
      from = last;
    }
  }
  return unique + text.slice(from);
}

/// Marks the objects of `value` (parsed from `text`) whose text repeated a key with [`DUPLICATE_KEYS`].
function markDuplicates(value: unknown, text: string): void {
  attachDuplicates(value, JSON.parse(uniqueKeys(text)));
}

function attachDuplicates(value: unknown, all: unknown): void {
  if (all === null || typeof all !== "object" || value === null || typeof value !== "object") return;
  if (Array.isArray(all)) {
    all.forEach((item, i) => attachDuplicates((value as unknown[])[i], item));
    return;
  }
  const last = new Map<string, unknown>();
  const repeated = new Set<string>();
  for (const [k, item] of Object.entries(all)) {
    const key = k.slice(0, k.lastIndexOf("\u0000"));
    if (last.has(key)) repeated.add(key);
    last.set(key, item);
  }
  for (const [key, item] of last) attachDuplicates((value as Record<string, unknown>)[key], item);
  if (repeated.size > 0) Object.defineProperty(value, DUPLICATE_KEYS, { value: repeated });
}

/// The object members of a parsed value.
function countMembers(value: unknown): number {
  if (value === null || typeof value !== "object" || value instanceof F64 || JSON.isRawJSON(value)) return 0;
  let n = 0;
  if (Array.isArray(value)) for (const item of value) n += countMembers(item);
  else for (const [, item] of Object.entries(value)) n += 1 + countMembers(item);
  return n;
}

/// `serde_json::from_slice::<Value>` (see [`parseJson`]): the bytes must be UTF-8 (a byte order mark is an error).
export function parseJsonBytes(bytes: Uint8Array): unknown {
  return parseJson(utf8Text(bytes));
}

function utf8Text(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch (error) {
    throw new JsonError((error as Error).message, 0, 0, "syntax");
  }
}

/// Every member in text order, repeated keys included (not enumerable).
/// It is set on an object of [`parseJsonOrdered`] whose members JavaScript does not list in text order.
/// That happens when a key repeats or looks like an array index.
export const ENTRIES: unique symbol = Symbol("entries");

/// The JSON text as serde_derive meets it: [`parseJson`]'s values, but each object keeps its members in text
/// order (no sorting), with [`ENTRIES`] where JavaScript cannot. [`sortedValue`] turns it into `parseJson`'s value.
export function parseJsonOrdered(text: string): unknown {
  const scan = prescan(text);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw parseError(text, error);
  }
  const kept = keepOrder(value, text, scan);
  return kept === REREAD ? JSON.parse(uniqueKeys(text), reviveOrdered as never) : kept;
}

/// [`parseJsonOrdered`] of UTF-8 bytes (a byte order mark is an error).
export function parseJsonBytesOrdered(bytes: Uint8Array): unknown {
  return parseJsonOrdered(utf8Text(bytes));
}

/// [`settleMarked`] without sorting: the marked number tokens as serde reads them.
/// Gives [`REREAD`] when `JSON.parse` did not keep the members in text order.
/// That happens with a key like an array index or a repeated key.
function keepOrder(value: unknown, text: string, scan: Scan): unknown {
  const marks = scan.marks;
  let next = 0;
  let ordinal = 0;
  let members = 0;
  const number = (n: number): unknown => {
    if (marks[next] !== ordinal++) return n;
    const out = exactNumber(text.slice(marks[next + 1], marks[next + 2]), n);
    next += 3;
    return out;
  };
  const walk = (node: object): void => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const item: unknown = node[i];
        if (typeof item === "number") node[i] = number(item);
        else if (item !== null && typeof item === "object") walk(item);
      }
      return;
    }
    const record = node as Record<string, unknown>;
    for (const key in record) {
      members += 1;
      const first = key.charCodeAt(0);
      if (first >= 0x30 && first <= 0x39 && isIndexKey(key)) throw REREAD;
      const item = record[key];
      if (typeof item === "number") record[key] = number(item);
      else if (item !== null && typeof item === "object") walk(item);
    }
  };
  try {
    if (typeof value === "number") return number(value);
    if (value !== null && typeof value === "object") walk(value);
    return ordinal === scan.numbers && members === scan.members ? value : REREAD;
  } catch (e) {
    if (e === REREAD) return REREAD;
    throw e;
  }
}

/// The reviver over [`uniqueKeys`] text: numbers from their source, objects with their real keys.
/// A repeated key keeps its last value.
/// Where JavaScript cannot keep the keys in text order, the object also gets [`ENTRIES`].
function reviveOrdered(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value === "number") return exactNumber(context?.source ?? String(value), value);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const entries: [string, unknown][] = [];
  const out: Record<string, unknown> = {};
  let listed = false;
  for (const [k, item] of Object.entries(value)) {
    const key = k.slice(0, k.lastIndexOf("\u0000"));
    const first = key.charCodeAt(0);
    if (Object.hasOwn(out, key) || (first >= 0x30 && first <= 0x39 && isIndexKey(key))) listed = true;
    entries.push([key, item]);
    setOwn(out, key, item);
  }
  if (listed) Object.defineProperty(out, ENTRIES, { value: entries });
  return out;
}

/// A [`parseJsonOrdered`] value as [`parseJson`] gives it: every object's keys in UTF-8 order, [`ENTRIES`]
/// dropped (a repeated key keeps its last value). Copies only the objects and arrays that change.
export function sortedValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const item: unknown = value[i];
      if (item === null || typeof item !== "object") continue;
      const sorted = sortedValue(item);
      if (sorted !== item) (out ??= value.slice())[i] = sorted;
    }
    return out ?? value;
  }
  if (value instanceof F64 || JSON.isRawJSON(value)) return value;
  const record = value as Record<string, unknown>;
  let inOrder = !Object.hasOwn(record, ENTRIES) && !Object.hasOwn(record, "__proto__");
  let changed: Map<string, unknown> | undefined;
  let previous: string | undefined;
  for (const key in record) {
    if (inOrder && previous !== undefined && compareKeys(previous, key) >= 0) inOrder = false;
    previous = key;
    const item = record[key];
    if (item === null || typeof item !== "object") continue;
    const sorted = sortedValue(item);
    if (sorted !== item) (changed ??= new Map()).set(key, sorted);
  }
  if (inOrder && changed === undefined) return record;
  const keys = Object.keys(record);
  const out: Record<string, unknown> = {};
  for (const key of inOrder ? keys : keys.toSorted(compareKeys)) setOwn(out, key, changed?.has(key) === true ? changed.get(key) : record[key]);
  return out;
}

/// The same as [`parseJsonBytes`] (kept for callers of the first core API).
export function readValue(bytes: Uint8Array): unknown {
  return parseJsonBytes(bytes);
}

/// The same as [`parseJson`] (kept for callers of the first core API).
export function parseJsonLossless(text: string): unknown {
  return parseJson(text);
}

/// A `serde_json::Value` number as this file represents it: safe integers as numbers, bigger integers as raw
/// JSON text, floats as numbers unless JavaScript would write them differently ([`F64`]).
export function valueOfNumber(n: ParserNumber): unknown {
  if (n.kind === "f64") return valueOfFloat(n.value);
  return typeof n.value === "number" ? n.value : JSON.rawJSON(n.value.toString());
}

/// An `f64` inside a `serde_json::Value`.
/// It is an [`F64`] where `JSON.stringify` would not write zmij's text, else the plain number.
/// Those are integral values below 1e21, -0, and values in [1e-6, 1e-5).
export function valueOfFloat(f: number): unknown {
  const abs = Math.abs(f);
  return (Number.isInteger(f) ? abs < 1e21 : abs < 1e-5 && abs >= 1e-6) ? new F64(f) : f;
}

/// A `serde_json::Map` (a BTreeMap) from its entries: keys in UTF-8 byte order.
export function sortedObject(entries: Map<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [...entries.keys()].toSorted(compareUtf8)) setOwn(out, key, entries.get(key));
  return out;
}

function setOwn(out: Record<string, unknown>, key: string, value: unknown): void {
  // `defineProperty`, so a `__proto__` key stays a key instead of setting the prototype.
  if (key === "__proto__") Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  else out[key] = value;
}

/// The reviver of the exact path: numbers from their source text, objects in key order.
function revive(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value === "number") return exactNumber(context?.source ?? String(value), value);
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return sortedRecord(value as Record<string, unknown>);
  return value;
}

/// A number token as serde_json reads it: an integer that fits u64/i64 exactly (raw JSON text beyond 2^53),
/// anything else an `f64` as serde_json read it ([`serdeF64`]).
function exactNumber(source: string, f: number): unknown {
  if (FLOAT_TOKEN.test(source) || source === "-0") return valueOfFloat(serdeF64(source));
  if (Number.isSafeInteger(f)) return f;
  const n = BigInt(source);
  return n > U64_MAX || n < I64_MIN ? valueOfFloat(serdeF64(source)) : JSON.rawJSON(source);
}

/// The object members [`settle`] met (fewer than the text's when a key repeats).
let settled = 0;

/// Sorts every object's keys (the plain path's result).
function settle(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item: unknown = value[i];
      if (item !== null && typeof item === "object") value[i] = settle(item);
    }
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    settled += 1;
    const item = record[key];
    if (item !== null && typeof item === "object") record[key] = settle(item);
  }
  return sortedRecord(record);
}

const REREAD = Symbol("reread");

/// [`settle`] that also puts back the marked number tokens as serde reads them.
/// `JSON.parse` keeps arrays and object keys in text order.
/// So the n-th number met in a depth-first walk is the n-th number token.
/// Gives [`REREAD`] when that does not hold.
/// A key like an array index comes first in JavaScript, and a duplicate key drops a value.
function settleMarked(value: unknown, text: string, scan: Scan): unknown {
  const marks = scan.marks;
  let next = 0;
  let ordinal = 0;
  let members = 0;
  const take = (n: number): unknown => {
    const out = exactNumber(text.slice(marks[next + 1], marks[next + 2]), n);
    next += 3;
    return out;
  };
  const walk = (node: object): object => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const item: unknown = node[i];
        if (typeof item === "number") {
          if (marks[next] === ordinal) node[i] = take(item);
          ordinal += 1;
        } else if (item !== null && typeof item === "object") node[i] = walk(item);
      }
      return node;
    }
    const record = node as Record<string, unknown>;
    for (const key in record) {
      members += 1;
      const first = key.charCodeAt(0);
      if (first >= 0x30 && first <= 0x39 && isIndexKey(key)) throw REREAD;
      const item = record[key];
      if (typeof item === "number") {
        if (marks[next] === ordinal) record[key] = take(item);
        ordinal += 1;
      } else if (item !== null && typeof item === "object") record[key] = walk(item);
    }
    return sortedRecord(record);
  };
  try {
    if (typeof value === "number") return take(value);
    const out = value !== null && typeof value === "object" ? walk(value) : value;
    return ordinal === scan.numbers && members === scan.members ? out : REREAD;
  } catch (e) {
    if (e === REREAD) return REREAD;
    throw e;
  }
}

/// `raw` with its keys in UTF-8 order (itself when they already are).
function sortedRecord(raw: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(raw);
  let sorted = !Object.hasOwn(raw, "__proto__");
  for (let i = 1; sorted && i < keys.length; i++) sorted = compareKeys(keys[i - 1] as string, keys[i] as string) < 0;
  if (sorted) return raw;
  const out: Record<string, unknown> = {};
  for (const key of keys.toSorted(compareKeys)) setOwn(out, key, raw[key]);
  return out;
}

/// `Ord` of `String` (UTF-8 bytes) on JavaScript strings: UTF-16 order, except that surrogates (astral chars)
/// sort after U+E000..U+FFFF.
function compareKeys(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return x >= 0xd800 && y >= 0xd800 ? utf8Rank(x) - utf8Rank(y) : x - y;
  }
  return a.length - b.length;
}

function utf8Rank(unit: number): number {
  return unit <= 0xdfff ? unit + 0x2000 : unit - 0x800;
}

/// What [`prescan`] found: the count of number tokens and of object members, and the number tokens whose plain
/// `JSON.parse` number is not serde's value, as flat `[ordinal, start, end]` triples.
interface Scan {
  numbers: number;
  members: number;
  marks: number[];
}

/// One pass over `text` outside strings.
/// Throws the refusals serde made that `JSON.parse` lacks: a 128th nested level, a number out of range, a lone
/// surrogate escape.
/// Marks each number token that needs its source text.
/// Those have an exponent, 16+ digits, `-0`, a fraction of zeros, a fraction that can round to an integer,
/// or the form 0.00000d.., which `JSON.stringify` writes differently.
/// Malformed text may get any answer, since `JSON.parse` refuses it anyway.
function prescan(text: string): Scan {
  const n = text.length;
  const marks: number[] = [];
  let depth = 0;
  let numbers = 0;
  let members = 0;
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      i = stringEnd(text, i);
      if (i < 0) return { numbers, members, marks };
    } else if (c === 0x3a) {
      members += 1;
    } else if (c === 0x5b || c === 0x7b) {
      if (++depth >= 128) throw errorAt(text, JsonCode.recursionLimit, i + 1);
    } else if (c === 0x5d || c === 0x7d) {
      depth -= 1;
    } else if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      const start = i;
      if (c === 0x2d) i += 1;
      const intStart = i;
      const zero = text.charCodeAt(i) === 0x30;
      while (isDigit(text.charCodeAt(i))) i += 1;
      const int = i - intStart;
      let flag = int >= 16 || (c === 0x2d && int === 1 && zero);
      if (text.charCodeAt(i) === 0x2e && isDigit(text.charCodeAt(i + 1))) {
        const fracStart = ++i;
        const first = text.charCodeAt(i);
        while (text.charCodeAt(i) === first) i += 1;
        const run = first === 0x30 || first === 0x39 ? i - fracStart : 0;
        while (isDigit(text.charCodeAt(i))) i += 1;
        // Up to 15 digits and no exponent, serde_json's f64 is the correctly rounded one.
        flag = int + i - fracStart >= 16 || (first === 0x30 && run === i - fracStart) || int + run >= 14 || (int === 1 && zero && first === 0x30 && run === 5);
      }
      const e = (text.charCodeAt(i) | 0x20) === 0x65;
      if (e) {
        flag = true;
        for (let x = text.charCodeAt(++i); isDigit(x) || x === 0x2b || x === 0x2d; x = text.charCodeAt(++i));
      }
      if ((e || int > 300) && Math.abs(serdeF64(text.slice(start, i))) === Infinity) throw errorAt(text, JsonCode.numberOutOfRange, i);
      if (flag) marks.push(numbers, start, i);
      numbers += 1;
      i -= 1;
    }
  }
  if (text.includes("\\u") && SURROGATE_ESCAPE.test(text)) {
    const at = loneSurrogate(text);
    if (at >= 0) throw errorAt(text, JsonCode.loneSurrogate, at);
  }
  return { numbers, members, marks };
}

/// The index of the quote that closes the string opened at `open`, or -1.
function stringEnd(text: string, open: number): number {
  let q = text.indexOf('"', open + 1);
  for (;;) {
    if (q < 0) return -1;
    let k = q - 1;
    while (text.charCodeAt(k) === 0x5c) k -= 1;
    if ((q - k) % 2 === 1) return q;
    q = text.indexOf('"', q + 1);
  }
}

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

/// The index after the first `\u` escape of a surrogate that is not a well-formed pair, or -1.
function loneSurrogate(text: string): number {
  for (let i = text.indexOf("\\"); i >= 0; i = text.indexOf("\\", i + 2)) {
    if (text.charCodeAt(i + 1) !== 0x75) continue;
    const u = Number.parseInt(text.slice(i + 2, i + 6), 16);
    if (u >= 0xdc00 && u <= 0xdfff) return i + 6;
    if (u >= 0xd800 && u <= 0xdbff) {
      if (!text.startsWith("\\u", i + 6)) return i + 6;
      const low = Number.parseInt(text.slice(i + 8, i + 12), 16);
      if (!(low >= 0xdc00 && low <= 0xdfff)) return i + 12;
      i += 6;
    }
  }
  return -1;
}

/// serde_json's `position_of_index`: 1-based line, column = bytes since the start of the line.
export function jsonPosition(bytes: Uint8Array | string, offset: number): { line: number; column: number } {
  const slice = typeof bytes === "string" ? encoder.encode(bytes) : bytes;
  let line = 1;
  let start = 0;
  const end = Math.min(offset, slice.length);
  for (let i = 0; i < end; i++) {
    if (slice[i] === 0x0a) {
      line += 1;
      start = i + 1;
    }
  }
  return { line, column: offset - start };
}

/// A [`JsonError`] at the UTF-16 index `index` of `text` (line and column count chars, not bytes).
function errorAt(text: string, code: string, index: number, category: JsonCategory = "syntax"): JsonError {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  let line = 1;
  for (let i = text.indexOf("\n"); i >= 0 && i < start; i = text.indexOf("\n", i + 1)) line += 1;
  return new JsonError(code, line, index - start, category);
}

/// The error for text `JSON.parse` refused: lossless-json's message (it names the position), as a [`JsonError`].
function parseError(text: string, error: unknown): unknown {
  if (!(error instanceof SyntaxError) || error instanceof JsonError) return error;
  try {
    losslessParse(text, null, { parseNumber: (s: string) => s, onDuplicateKey: ({ newValue }) => newValue });
  } catch (e) {
    const m = /^(.*) at position (\d+)$/s.exec((e as Error).message);
    if (m !== null) {
      const eof = (m[1] as string).includes("reached end of input");
      return errorAt(text, m[1] as string, Number(m[2]) + (eof ? 0 : 1), eof ? "eof" : "syntax");
    }
  }
  return new JsonError(error.message, 0, 0, "syntax");
}
