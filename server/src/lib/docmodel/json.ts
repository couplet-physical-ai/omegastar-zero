import { F64, formatF64 as coreFormatF64, jsonText, parseJson } from "../../core/index.ts";

// JSON values with serde_json semantics. The server stores attrs and other free-form values as JSON values.
// Object keys use UTF-8 byte order, like a `BTreeMap`. The helpers preserve that order.
// They also preserve prototype keys (`constructor`, `__proto__`, ...) as ordinary data.

/**
 * A JSON value (`serde_json::Value`). `serde_json` distinguishes integers (`50`) from floats (`50.0`).
 * The distinction affects wire output and equality (`Number(50) != Number(50.0)`).
 *
 * This matches the server-wide representation in `core/json.ts`.
 * An integral JS `number` is a serde integer; a non-integral one is a serde float.
 *
 * `JsonFloat` (`F64`) represents any serde float. `parseJson` boxes floats whose JS text differs from serde's,
 * such as `50.0` and `1e-6`. `JSON.rawJSON` preserves exact integers beyond 2^53.
 * Use `fromF64` to build Rust floats, `asF64` to read numbers, and `isNumber` to test them.
 */
export type Json = null | boolean | number | JsonFloat | RawInt | string | Json[] | JsonObject;

/** An exact integer beyond 2^53 as raw JSON text (what core's `parseJson` gives for one). */
export interface RawInt {
  readonly rawJSON: string;
}

/**
 * A serde_json float (core's `F64`): JS has no float/integer distinction, so it is boxed. Immutable;
 * `JSON.stringify` writes it as serde_json does (`50.0`, `1e+16`, `1e-6`).
 */
export const JsonFloat = F64;
export type JsonFloat = F64;

function isRawInt(v: unknown): v is RawInt {
  return typeof v === "object" && v !== null && JSON.isRawJSON(v);
}

/** `serde_json::Number::from_f64(f)` / `Value::from(f64)` as a `Json` (`undefined` for NaN and infinities). */
export function fromF64(f: number): Json | undefined {
  if (!Number.isFinite(f)) return undefined;
  return new JsonFloat(f);
}

/** `Value::from(i64 | u64)`: an integer (precision beyond 2^53 is lost, as in every JS number). */
export function fromInt(n: number): Json {
  return n === 0 ? 0 : n;
}

/** `Value::is_number`. */
export function isNumber(v: Json | undefined): v is number | JsonFloat | RawInt {
  return typeof v === "number" || v instanceof JsonFloat || isRawInt(v);
}

/** An integral JS number that serde can hold as an integer (`i64` or `u64` range); anything else is a float. */
function intNumber(v: number): boolean {
  return Number.isInteger(v) && v >= -9223372036854775808 && v < 18446744073709551616;
}

/** `Value::is_f64` (`Number::is_f64`): a serde float (a plain number past the `i64`/`u64` range is one too). */
export function isF64(v: Json | undefined): boolean {
  return v instanceof JsonFloat || (typeof v === "number" && !intNumber(v));
}

/** `Value::is_i64 || is_u64`: a serde integer. */
export function isInt(v: Json | undefined): v is number | RawInt {
  return (typeof v === "number" && intNumber(v)) || isRawInt(v);
}

/** The exact value of a serde integer. */
function intValue(v: Json | undefined): bigint | undefined {
  if (typeof v === "number" && intNumber(v)) return BigInt(v);
  if (isRawInt(v)) return BigInt(v.rawJSON);
  return undefined;
}

/** `Value::as_i64`: an integer in i64 range (never a float, even `2.0`). */
export function asI64(v: Json | undefined): number | undefined {
  const b = intValue(v);
  return b !== undefined && b >= -9223372036854775808n && b <= 9223372036854775807n ? Number(b) : undefined;
}

/** `Value::as_u64`: a non-negative integer (never a float). */
export function asU64(v: Json | undefined): number | undefined {
  const b = intValue(v);
  return b !== undefined && b >= 0n && b <= 18446744073709551615n ? Number(b) : undefined;
}

/**
 * `serde_json::Number`'s `Display` / `to_string` for a number value: integers in decimal, floats as serde_json writes
 * them (zmij shortest digits: `50.0`, `0.001`, `1e-6`, `1.5e+16`).
 */
export function numberToString(v: number | JsonFloat | RawInt): string {
  if (v instanceof JsonFloat) return formatF64(v.value);
  if (isRawInt(v)) return v.rawJSON;
  if (intNumber(v)) return intToString(v);
  return formatF64(v);
}

/** An integral JS number as Rust prints an i64/u64 (no exponent, no `-0`). */
function intToString(n: number): string {
  if (Object.is(n, -0)) return "0";
  if (Math.abs(n) < 1e21) return n.toString();
  return BigInt(n).toString();
}

/**
 * serde_json's float format (`zmij` `format_finite`): shortest round-trip digits.
 * Decimal exponents -5 through 15 use fixed notation.
 */
export function formatF64(f: number): string {
  return coreFormatF64(f);
}

/**
 * `serde_json::from_str::<Value>(text)` (core's `parseJson`; throws `SyntaxError` where serde_json errs): integers
 * exact, floats as described on `Json`, keys in `BTreeMap` order.
 */
export function parse(text: string): Json {
  return parseJson(text) as Json;
}

/** `serde_json::from_str::<Number>(s)` (surrounding JSON whitespace allowed); `undefined` where serde_json errs. */
export function parseNumber(s: string): number | JsonFloat | RawInt | undefined {
  const t = s.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, "");
  if (!/^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(t)) return undefined;
  if (!Number.isFinite(Number(t))) return undefined;
  return parseJson(t) as number | JsonFloat | RawInt;
}

/** A JSON object (`serde_json::Map<String, Value>`). Read it with `get`/`has`, write it with `set`/`remove`. */
export interface JsonObject {
  [key: string]: Json;
}

/** Rust `str::cmp` (byte order of UTF-8, which is code point order); JS `<` compares UTF-16 units instead. */
export function cmpStr(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return fixUnit(x) - fixUnit(y);
  }
  return a.length - b.length;
}

/** Maps a UTF-16 unit so that unit order equals code point order (surrogates sort above U+E000..U+FFFF). */
function fixUnit(c: number): number {
  if (c >= 0xe000) return c - 0x800;
  if (c >= 0xd800) return c + 0x2000;
  return c;
}

export function isObject(v: Json | undefined): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof JsonFloat) && !isRawInt(v);
}

/** `map.get(key)`: own properties only. */
export function get(o: JsonObject, key: string): Json | undefined {
  return Object.hasOwn(o, key) ? o[key] : undefined;
}

/** `map.contains_key(key)`. */
export function has(o: JsonObject, key: string): boolean {
  return Object.hasOwn(o, key);
}

/** `map.insert(key, value)`; returns the previous value. Safe for `__proto__`. */
export function set(o: JsonObject, key: string, value: Json): Json | undefined {
  const old = get(o, key);
  if (key === "__proto__") {
    Object.defineProperty(o, key, { value, writable: true, enumerable: true, configurable: true });
  } else {
    o[key] = value;
  }
  return old;
}

/** `map.remove(key)`; returns the removed value. */
export function remove(o: JsonObject, key: string): Json | undefined {
  const old = get(o, key);
  if (old !== undefined) delete o[key];
  return old;
}

/** The keys in `BTreeMap` order. */
export function keys(o: JsonObject): string[] {
  return Object.keys(o).toSorted(cmpStr);
}

/** The entries in `BTreeMap` order. */
export function entries(o: JsonObject): [string, Json][] {
  return keys(o).map((k) => [k, o[k] as Json]);
}

/** A fresh empty object (`Map::new()`). */
export function object(): JsonObject {
  return {};
}

/** An object from entries (later keys win, like repeated `insert`). */
export function fromEntries(list: Iterable<readonly [string, Json]>): JsonObject {
  const o: JsonObject = {};
  for (const [k, v] of list) set(o, k, v);
  return o;
}

/** Number of entries (`map.len()`). */
export function size(o: JsonObject): number {
  return Object.keys(o).length;
}

/** `Value::clone`: a deep copy. */
export function clone<T extends Json>(v: T): T {
  if (v === null || typeof v !== "object" || v instanceof JsonFloat || isRawInt(v)) return v;
  if (Array.isArray(v)) return v.map((x) => clone(x)) as T;
  const out: JsonObject = {};
  for (const k of Object.keys(v)) set(out, k, clone((v as JsonObject)[k] as Json));
  return out as T;
}

/** `Value == Value` (objects compare as maps; key order never matters). */
export function eq(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (isNumber(a) || isNumber(b)) {
    if (!isNumber(a) || !isNumber(b) || isF64(a) !== isF64(b)) return false;
    if (isF64(a)) return asF64(a) === asF64(b);
    return intValue(a) === intValue(b);
  }
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!eq(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    if (!Object.hasOwn(b, k) || !eq(a[k], b[k])) return false;
  }
  return true;
}

/** The value as serde_json serializes it: object keys in `BTreeMap` order (a deep copy). */
export function sorted(v: Json): Json {
  if (typeof v === "number" && !intNumber(v) && Number.isFinite(v)) return new JsonFloat(v);
  if (v === null || typeof v !== "object" || v instanceof JsonFloat || isRawInt(v)) return v;
  if (Array.isArray(v)) return v.map(sorted);
  const out: JsonObject = {};
  for (const k of keys(v)) set(out, k, sorted(v[k] as Json));
  return out;
}

/** `serde_json::to_string(&value)` for a `Value`: every object's keys in byte order (core's writer). */
export function stringify(v: Json): string {
  return jsonText(sorted(v));
}

/** Value kind names as serde_json's `Value` has them, for messages. */
export function kindOf(v: Json | undefined): "null" | "boolean" | "number" | "string" | "array" | "object" {
  if (v === null || v === undefined) return "null";
  if (v instanceof JsonFloat || isRawInt(v)) return "number";
  if (Array.isArray(v)) return "array";
  if (typeof v === "object") return "object";
  return typeof v as "boolean" | "number" | "string";
}

/** `Value::as_str`. */
export function asStr(v: Json | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** `Value::as_f64` (any number). */
export function asF64(v: Json | undefined): number | undefined {
  if (v instanceof JsonFloat) return v.value;
  if (isRawInt(v)) return Number(v.rawJSON);
  return typeof v === "number" ? v : undefined;
}

/** `Value::as_bool`. */
export function asBool(v: Json | undefined): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

/** `Value::as_array`. */
export function asArray(v: Json | undefined): Json[] | undefined {
  return Array.isArray(v) ? v : undefined;
}

/** `Value::as_object`. */
export function asObject(v: Json | undefined): JsonObject | undefined {
  return isObject(v) ? v : undefined;
}

/** `Value::is_null` (an absent value is not null). */
export function isNull(v: Json | undefined): boolean {
  return v === null;
}

/** A `Map` (Rust `BTreeMap<String, _>`) iterated in key order. */
export function sortedMapEntries<V>(m: ReadonlyMap<string, V>): [string, V][] {
  return [...m.entries()].toSorted((a, b) => cmpStr(a[0], b[0]));
}

/** A `Map<string, V>` as a JSON object in `BTreeMap` order (serde of a `BTreeMap<String, V>`). */
export function mapToJson<V>(m: ReadonlyMap<string, V>, value: (v: V) => Json): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of sortedMapEntries(m)) set(out, k, value(v));
  return out;
}
