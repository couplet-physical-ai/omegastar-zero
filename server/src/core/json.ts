//! JSON exactly as serde_json 1.0.157 wrote and read it.
//!
//! `JSON.stringify` matches serde_json for strings, integers, bools, null, arrays and objects (compact, same
//! escapes), but not for `f64`: Rust writes `1.0`, `1e+21`, `1.5e-7` (zmij's format), JavaScript writes `1`,
//! `1e+21`, `1.5e-7`. Wrap Rust `f64` fields in [`f64`]; `JSON.stringify`, `c.json` and [`jsonText`] then all
//! write serde's text (the marker serializes through `JSON.rawJSON`).
//!
//! A `serde_json::Value` (what `json!` builds and what Rust read upstream bodies into) keeps object keys in
//! sorted order (a BTreeMap: the crate has no `preserve_order`), integers as integers and every number with a
//! fraction or exponent as `f64`. [`parseJson`] reads text that way and [`sortKeys`] sorts a `json!`-style
//! object you build by hand.

//!
//! This file imports nothing from the rest of the server, so pure libraries (lib/docmodel) share it.

/// Byte order of UTF-8 strings, as Rust's `String` `Ord` (and so `BTreeMap` key order).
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

/// JSON text written verbatim at any depth by [`jsonText`] (and so by `json()` answers and json/jsonb
/// parameters): serde_json's `RawValue`. The text must already be valid JSON as serde would write it, e.g. from
/// `jsonText` in a blocking task.
export class RawJson {
  constructor(readonly text: string) {}
}

/// A [`RawJson`] of `text`.
export function rawJson(text: string): RawJson {
  return new RawJson(text);
}

/// Compact JSON text as serde_json writes it (`JSON.stringify`, with [`F64`] values in zmij's format and
/// `bigint` values as integers). `undefined` object fields are left out, as `JSON.stringify` does.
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

/// `JSON.stringify` by hand: an object with an array-index-like key is a map (a Rust struct never has such a
/// field) and is written in BTreeMap order, as JavaScript would put those keys first.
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

/// `serde_json::from_str::<Value>`: keys sorted, integers exact, every `f64` written back as serde writes it,
/// so `JSON.stringify` of the result gives serde's text. `Db` reads `json`/`jsonb` columns this way. Use [`num`]
/// to read a number that may be an [`F64`] or a raw big integer. Throws [`JsonError`] (a `SyntaxError`) with
/// serde_json's text, line and column.
export function parseJson(text: string): unknown {
  const fast = fastParse(text);
  if (fast !== FALLBACK) return fast;
  return readValue(encoder.encode(text));
}

/// `serde_json::from_slice::<Value>` (see [`parseJson`]).
export function parseJsonBytes(bytes: Uint8Array): unknown {
  let text: string | undefined;
  try {
    text = strictUtf8.decode(bytes);
  } catch {
    text = undefined;
  }
  if (text !== undefined) {
    const fast = fastParse(text);
    if (fast !== FALLBACK) return fast;
  }
  return readValue(bytes);
}

/// `serde_json::from_slice::<Value>` on the byte-level reader alone (what [`parseJson`] falls back to; its
/// result is the same, the fast path only saves time).
export function readValue(bytes: Uint8Array): unknown {
  const reader = new JsonReader(bytes);
  const value = reader.parseValue();
  reader.end();
  return value;
}

// The fast path: one scan of the text (nesting depth, and every number token that is not a plain integer of at
// most 15 digits), then `JSON.parse` of the text with those tokens swapped for marker strings, then one walk that
// sorts keys (BTreeMap order) and puts back each marked number as the reader computes it. It gives the reader's
// exact result, or [`FALLBACK`] (the reader then runs, with serde's error texts) whenever the two could differ:
// text `JSON.parse` refuses, a `\u` escape in the surrogate range (serde refuses a lone one), text that is not
// well-formed UTF-16, nesting past serde's recursion limit, a number token serde refuses, or a `\u0000` escape
// next to marked numbers (markers start with U+0000).

const FALLBACK = Symbol("fallback");
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const SURROGATE_ESCAPE = /\\u[dD][89abcdefABCDEF]/;
const DECIMAL = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;
/// Nested arrays and objects serde_json reads (`remaining_depth` 128, failing on the 128th).
const MAX_DEPTH = 127;
const MARK = "\\u0000";
/// Text that may hold a char where UTF-16 order is not UTF-8 order (U+D800 and up, raw or escaped).
const WIDE = /[\uD800-\uFFFF]|\\u[dDeEfF]/;

class Fallback extends Error {}

/// The depth and the number tokens to mark (start and end offsets, flat), or `undefined` to fall back.
function scan(text: string): number[] | undefined {
  const n = text.length;
  const marks: number[] = [];
  let depth = 0;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      let from = i + 1;
      for (;;) {
        const q = text.indexOf('"', from);
        if (q < 0) return undefined;
        let k = q - 1;
        while (text.charCodeAt(k) === 0x5c) k -= 1;
        if ((q - 1 - k) % 2 === 0) {
          i = q + 1;
          break;
        }
        from = q + 1;
      }
      continue;
    }
    if (c === 0x5b || c === 0x7b) {
      depth += 1;
      if (depth > MAX_DEPTH) return undefined;
    } else if (c === 0x5d || c === 0x7d) {
      depth -= 1;
    } else if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      const start = c === 0x2d ? i + 1 : i;
      let j = start;
      while (j < n && isDigit(text.charCodeAt(j))) j += 1;
      const intEnd = j;
      let fracEnd = -1;
      if (j < n && text.charCodeAt(j) === 0x2e) {
        j += 1;
        while (j < n && isDigit(text.charCodeAt(j))) j += 1;
        fracEnd = j;
      }
      let other = false;
      while (j < n) {
        const d = text.charCodeAt(j);
        if (isDigit(d) || d === 0x2e || d === 0x65 || d === 0x45 || d === 0x2b || d === 0x2d) {
          other = true;
          j += 1;
        } else break;
      }
      if (other || !plainNumber(text, c === 0x2d, start, intEnd, fracEnd)) marks.push(i, j);
      i = j;
      continue;
    }
    i += 1;
  }
  return marks;
}

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

/// Whether `JSON.parse` already gives the number as the reader does (a JavaScript number, no [`F64`]): an
/// integer of at most 15 digits (not `-0`), or a number with a nonzero fraction, at most 15 significant digits
/// and a value of at least 1e-5 (fixed notation in both writers). Others are marked; malformed ones are left to
/// `JSON.parse` or the mark's own check.
function plainNumber(text: string, negative: boolean, start: number, intEnd: number, fracEnd: number): boolean {
  const intLen = intEnd - start;
  if (intLen === 0) return false;
  const zeroInt = text.charCodeAt(start) === 0x30;
  if (fracEnd < 0) return intLen <= 15 && !(negative && zeroInt);
  const fracLen = fracEnd - intEnd - 1;
  let zeros = 0;
  while (zeros < fracLen && text.charCodeAt(intEnd + 1 + zeros) === 0x30) zeros += 1;
  if (zeros === fracLen) return false;
  if (zeroInt && intLen === 1) return zeros <= 4 && fracLen - zeros <= 15;
  return intLen + fracLen <= 15;
}

function fastParse(text: string): unknown {
  if (SURROGATE_ESCAPE.test(text) || !text.isWellFormed()) return FALLBACK;
  const marks = scan(text);
  if (marks === undefined) return FALLBACK;
  let source = text;
  let numbers: unknown[] = [];
  if (marks.length > 0) {
    if (text.includes(MARK)) return FALLBACK;
    numbers = [];
    const parts: string[] = [];
    let last = 0;
    try {
      for (let k = 0; k < marks.length; k += 2) {
        const start = marks[k] as number;
        const end = marks[k + 1] as number;
        numbers.push(numberValue(text.slice(start, end)));
        parts.push(text.slice(last, start), `"${MARK}${numbers.length - 1}"`);
        last = end;
      }
    } catch {
      return FALLBACK;
    }
    parts.push(text.slice(last));
    source = parts.join("");
  }
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return FALLBACK;
  }
  return settle(value, numbers.length > 0 ? numbers : undefined, !WIDE.test(text));
}

/// Sorts every object's keys and puts back the marked numbers.
function settle(value: unknown, numbers: unknown[] | undefined, utf16: boolean): unknown {
  if (typeof value === "string") {
    return numbers !== undefined && value.charCodeAt(0) === 0 ? numbers[Number(value.slice(1))] : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (item !== null && (typeof item === "object" || (numbers !== undefined && typeof item === "string"))) {
        value[i] = settle(item, numbers, utf16);
      }
    }
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    const item = record[key];
    if (item !== null && (typeof item === "object" || (numbers !== undefined && typeof item === "string"))) {
      record[key] = settle(item, numbers, utf16);
    }
  }
  return sortedRecord(record, utf16);
}

/// A number token (not a plain integer of at most 15 digits) as the reader gives it.
function numberValue(source: string): unknown {
  const m = DECIMAL.exec(source);
  if (m === null) throw new Fallback();
  const [, sign, int, frac = "", exp] = m as unknown as [string, string, string, string | undefined, string | undefined];
  const negative = sign === "-";
  if (frac === "" && exp === undefined) {
    if (int === "0") return new F64(-0);
    const n = BigInt(source);
    if (negative ? n >= I64_MIN : n <= U64_MAX) return valueOfNumber({ kind: negative ? "i64" : "u64", value: intValue(n) });
  }
  // A huge exponent: the reader's own routine (it may refuse the number).
  if (exp !== undefined && exp.length > 6) return valueOfNumber(rereadNumber(source));
  return valueOfFloat(serdeFloat(negative, int, frac, exp === undefined ? 0 : Number(exp)));
}

/// serde_json's float without `float_roundtrip`: the significand takes digits while it fits a u64 (later integer
/// digits raise the exponent, later fraction digits are dropped), then `f64_from_parts`.
function serdeFloat(negative: boolean, int: string, frac: string, exp: number): number {
  const all = int + frac;
  let first = 0;
  while (first < all.length && all.charCodeAt(first) === 0x30) first += 1;
  let end = Math.min(all.length, first + 19);
  if (end < all.length && end - first === 19 && BigInt(all.slice(first, end + 1)) <= U64_MAX) end += 1;
  let exponent: number;
  if (end <= int.length) exponent = exp + (int.length - end);
  else exponent = exp - (end - int.length);
  let f = first < end ? Number(BigInt(all.slice(first, end))) : 0;
  for (;;) {
    const pow = POW10[Math.abs(exponent)];
    if (pow !== undefined) {
      if (exponent >= 0) {
        f *= pow;
        if (!Number.isFinite(f)) throw new Fallback();
      } else {
        f /= pow;
      }
      break;
    }
    if (f === 0) break;
    if (exponent >= 0) throw new Fallback();
    f /= 1e308;
    exponent += 308;
  }
  return negative ? -f : f;
}

function rereadNumber(source: string): ParserNumber {
  const reader = new JsonReader(encoder.encode(source));
  try {
    const negative = reader.peek() === 0x2d;
    if (negative) reader.eat();
    return reader.parseInteger(!negative);
  } catch {
    throw new Fallback();
  }
}

/// `Ord` of `String` (UTF-8 bytes) on JavaScript strings: UTF-16 order, except that surrogates (astral chars)
/// sort after U+E000..U+FFFF.
function compareKeys(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return utf8Rank(x) - utf8Rank(y);
  }
  return a.length - b.length;
}

function utf8Rank(unit: number): number {
  if (unit < 0xd800) return unit;
  if (unit <= 0xdfff) return unit + 0x2000;
  return unit - 0x800;
}

/// `raw` with its keys in UTF-8 order. `utf16` says no key can hold a char where UTF-16 and UTF-8 order differ.
function sortedRecord(raw: Record<string, unknown>, utf16: boolean): Record<string, unknown> {
  const keys = Object.keys(raw);
  const n = keys.length;
  let sorted = true;
  for (let i = 1; i < n; i++) {
    const a = keys[i - 1] as string;
    const b = keys[i] as string;
    if (utf16 ? a > b : compareKeys(a, b) > 0) {
      sorted = false;
      break;
    }
  }
  if (sorted && !Object.hasOwn(raw, "__proto__")) return raw;
  if (!utf16) keys.sort(compareKeys);
  else if (n > 24) keys.sort();
  else {
    // Insertion sort: objects are small, and this beats the native sort's setup.
    for (let i = 1; i < n; i++) {
      const key = keys[i] as string;
      let j = i - 1;
      while (j >= 0 && (keys[j] as string) > key) {
        keys[j + 1] = keys[j] as string;
        j -= 1;
      }
      keys[j + 1] = key;
    }
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = raw[key];
    if (key === "__proto__") {
      Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
    } else {
      out[key] = value;
    }
  }
  return out;
}

/// The same as [`parseJson`] (kept for callers of the first core API).
export function parseJsonLossless(text: string): unknown {
  return parseJson(text);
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

/// JSON text read so that writing it back keeps every number byte for byte (`JSON.rawJSON` of its source,
/// except safe integers already in canonical form) and every key in its order. For the CLI, which prints
/// what the server sent.
export function parseJsonKeepingNumbers(text: string): unknown {
  return JSON.parse(text, ((_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value === "number" && context?.source !== undefined) {
      return Number.isSafeInteger(value) && String(value) === context.source ? value : JSON.rawJSON(context.source);
    }
    return value;
  }) as never);
}

// ---------------------------------------------------------------------------------------------------------------
// serde_json's reader: a port of `Deserializer<SliceRead>`'s byte-level parsing (no `float_roundtrip`, no
// `arbitrary_precision`), with its error texts and positions. `core/serde` builds typed deserialization on it.

/// serde_json's error category (`Error::classify`).
export type JsonCategory = "syntax" | "eof" | "data";

/// A serde_json error: `message` is its `Display` (`code at line L column C`, or `code` alone when the position
/// is unknown, line 0).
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

/// serde_json's `ErrorCode` texts.
export const JsonCode = {
  eofList: "EOF while parsing a list",
  eofObject: "EOF while parsing an object",
  eofString: "EOF while parsing a string",
  eofValue: "EOF while parsing a value",
  expectedColon: "expected `:`",
  expectedListCommaOrEnd: "expected `,` or `]`",
  expectedObjectCommaOrEnd: "expected `,` or `}`",
  expectedIdent: "expected ident",
  expectedValue: "expected value",
  invalidEscape: "invalid escape",
  invalidNumber: "invalid number",
  numberOutOfRange: "number out of range",
  invalidUnicode: "invalid unicode code point",
  controlCharacter: "control character (\\u0000-\\u001F) found while parsing a string",
  keyMustBeAString: "key must be a string",
  loneLeadingSurrogate: "lone leading surrogate in hex escape",
  trailingComma: "trailing comma",
  trailingCharacters: "trailing characters",
  unexpectedEndOfHexEscape: "unexpected end of hex escape",
  recursionLimit: "recursion limit exceeded",
  expectedNumericKey: "invalid value: expected key to be a number in quotes",
  expectedDoubleQuote: "expected `\"`",
} as const;

const EOF_CODES = new Set<string>([JsonCode.eofList, JsonCode.eofObject, JsonCode.eofString, JsonCode.eofValue]);

/// A number as serde_json's parser returns it: an integer that fits u64 (`u64`) or i64 (`i64`), as a plain
/// number when it is a safe integer and a `bigint` otherwise, or an `f64`.
export type ParserNumber = { kind: "u64" | "i64"; value: number | bigint } | { kind: "f64"; value: number };

const U64_MAX = 18_446_744_073_709_551_615n;
const I64_MIN = -9_223_372_036_854_775_808n;
const I32_MAX = 2_147_483_647;
const I32_MIN = -2_147_483_648;
const POW10: number[] = Array.from({ length: 309 }, (_, i) => Number(`1e${i}`));
const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/// Length of the longest valid UTF-8 prefix of `bytes` (Rust's `Utf8Error::valid_up_to`), or -1 when all valid.
export function utf8ValidUpTo(bytes: Uint8Array): number {
  let i = 0;
  const n = bytes.length;
  while (i < n) {
    const b = bytes[i] as number;
    if (b < 0x80) {
      i += 1;
      continue;
    }
    let need: number;
    let lo = 0x80;
    let hi = 0xbf;
    if (b >= 0xc2 && b <= 0xdf) need = 1;
    else if (b === 0xe0) {
      need = 2;
      lo = 0xa0;
    } else if ((b >= 0xe1 && b <= 0xec) || b === 0xee || b === 0xef) need = 2;
    else if (b === 0xed) {
      need = 2;
      hi = 0x9f;
    } else if (b === 0xf0) {
      need = 3;
      lo = 0x90;
    } else if (b >= 0xf1 && b <= 0xf3) need = 3;
    else if (b === 0xf4) {
      need = 3;
      hi = 0x8f;
    } else return i;
    const first = bytes[i + 1];
    if (first === undefined || first < lo || first > hi) return i;
    for (let k = 2; k <= need; k++) {
      const c = bytes[i + k];
      if (c === undefined || c < 0x80 || c > 0xbf) return i;
    }
    i += need + 1;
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

function isWs(b: number | undefined): boolean {
  return b === 0x20 || b === 0x0a || b === 0x09 || b === 0x0d;
}

function hexValue(b: number): number {
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x61 && b <= 0x66) return b - 0x57;
  if (b >= 0x41 && b <= 0x46) return b - 0x37;
  return -1;
}

/// serde_json's `Deserializer` over a byte slice: the byte-level parsing every typed deserializer shares.
export class JsonReader {
  index = 0;
  /// `remaining_depth`: 128 nested arrays/objects at most.
  depth = 128;

  constructor(readonly slice: Uint8Array) {}

  /// The error at byte `index` (serde_json's `Error::syntax`).
  errorAt(code: string, index: number): JsonError {
    const { line, column } = jsonPosition(this.slice, index);
    return new JsonError(code, line, column, EOF_CODES.has(code) ? "eof" : "syntax");
  }

  /// `error`: the position of the last byte read.
  error(code: string): JsonError {
    return this.errorAt(code, this.index);
  }

  /// `peek_error`: the position of the next byte.
  peekError(code: string): JsonError {
    return this.errorAt(code, Math.min(this.slice.length, this.index + 1));
  }

  /// `fix_position`: a data error without a position gets the current one.
  fixPosition(error: unknown): unknown {
    if (error instanceof JsonError && error.line === 0) {
      const { line, column } = jsonPosition(this.slice, this.index);
      return new JsonError(error.code, line, column, error.category);
    }
    return error;
  }

  peek(): number | undefined {
    return this.slice[this.index];
  }

  peekOrNull(): number {
    return this.slice[this.index] ?? 0;
  }

  eat(): void {
    this.index += 1;
  }

  next(): number | undefined {
    const b = this.slice[this.index];
    if (b !== undefined) this.index += 1;
    return b;
  }

  /// `parse_whitespace`: skips whitespace and peeks.
  ws(): number | undefined {
    const slice = this.slice;
    let i = this.index;
    while (isWs(slice[i])) i += 1;
    this.index = i;
    return slice[i];
  }

  /// `Deserializer::end`: only whitespace may follow.
  end(): void {
    if (this.ws() !== undefined) throw this.peekError(JsonCode.trailingCharacters);
  }

  /// `check_recursion` entering `[` or `{` (the caller eats it).
  enter(): void {
    this.depth -= 1;
    if (this.depth === 0) throw this.peekError(JsonCode.recursionLimit);
  }

  leave(): void {
    this.depth += 1;
  }

  /// `parse_ident` (after the first letter).
  parseIdent(rest: string): void {
    for (let i = 0; i < rest.length; i++) {
      const b = this.next();
      if (b === undefined) throw this.error(JsonCode.eofValue);
      if (b !== rest.charCodeAt(i)) throw this.error(JsonCode.expectedIdent);
    }
  }

  /// `parse_object_colon`.
  parseObjectColon(): void {
    const b = this.ws();
    if (b === 0x3a) this.eat();
    else if (b === undefined) throw this.peekError(JsonCode.eofObject);
    else throw this.peekError(JsonCode.expectedColon);
  }

  /// `end_seq` (always runs after a seq visitor, even a failed one).
  endSeq(): void {
    const b = this.ws();
    if (b === 0x5d) {
      this.eat();
      return;
    }
    if (b === 0x2c) {
      this.eat();
      const after = this.ws();
      throw this.peekError(after === 0x5d ? JsonCode.trailingComma : JsonCode.trailingCharacters);
    }
    if (b === undefined) throw this.peekError(JsonCode.eofList);
    throw this.peekError(JsonCode.trailingCharacters);
  }

  /// `end_map`.
  endMap(): void {
    const b = this.ws();
    if (b === 0x7d) {
      this.eat();
      return;
    }
    if (b === 0x2c) throw this.peekError(JsonCode.trailingComma);
    if (b === undefined) throw this.peekError(JsonCode.eofObject);
    throw this.peekError(JsonCode.trailingCharacters);
  }

  /// `SeqAccess::has_next_element`; `first` is the access's state.
  hasNextElement(state: { first: boolean }): boolean {
    const b = this.ws();
    if (b === undefined) throw this.peekError(JsonCode.eofList);
    if (b === 0x5d) return false;
    if (state.first) {
      state.first = false;
      return true;
    }
    if (b === 0x2c) {
      this.eat();
      const after = this.ws();
      if (after === 0x5d) throw this.peekError(JsonCode.trailingComma);
      if (after === undefined) throw this.peekError(JsonCode.eofValue);
      return true;
    }
    throw this.peekError(JsonCode.expectedListCommaOrEnd);
  }

  /// `MapAccess::has_next_key`; on `true` the reader is at the key's `"`.
  hasNextKey(state: { first: boolean }): boolean {
    const b = this.ws();
    if (b === undefined) throw this.peekError(JsonCode.eofObject);
    if (b === 0x7d) return false;
    if (state.first) {
      state.first = false;
      if (b === 0x22) return true;
      throw this.peekError(JsonCode.keyMustBeAString);
    }
    if (b === 0x2c) {
      this.eat();
      const after = this.ws();
      if (after === 0x22) return true;
      if (after === 0x7d) throw this.peekError(JsonCode.trailingComma);
      if (after === undefined) throw this.peekError(JsonCode.eofValue);
      throw this.peekError(JsonCode.keyMustBeAString);
    }
    throw this.peekError(JsonCode.expectedObjectCommaOrEnd);
  }

  // Strings.

  /// `parse_str` after the opening quote: the string, or serde_json's error.
  parseStr(): string {
    const slice = this.slice;
    let start = this.index;
    let scratch: number[] | undefined;
    for (;;) {
      let i = this.index;
      while (i < slice.length) {
        const b = slice[i] as number;
        if (b === 0x22 || b === 0x5c || b < 0x20) break;
        i += 1;
      }
      this.index = i;
      if (i === slice.length) throw this.error(JsonCode.eofString);
      const b = slice[i] as number;
      if (b === 0x22) {
        let bytes: Uint8Array;
        if (scratch === undefined) bytes = slice.subarray(start, i);
        else {
          for (let k = start; k < i; k++) scratch.push(slice[k] as number);
          bytes = Uint8Array.from(scratch);
        }
        this.index = i + 1;
        return this.asStr(bytes);
      }
      if (b === 0x5c) {
        scratch ??= [];
        for (let k = start; k < i; k++) scratch.push(slice[k] as number);
        this.index = i + 1;
        this.parseEscape(scratch);
        start = this.index;
      } else {
        this.index = i + 1;
        throw this.error(JsonCode.controlCharacter);
      }
    }
  }

  private asStr(bytes: Uint8Array): string {
    try {
      return utf8.decode(bytes);
    } catch {
      const valid = utf8ValidUpTo(bytes);
      const { line, column } = jsonPosition(this.slice, this.index);
      return this.throwAt(JsonCode.invalidUnicode, line, Math.max(0, column - (bytes.length - valid)));
    }
  }

  private throwAt(code: string, line: number, column: number): never {
    throw new JsonError(code, line, column, "syntax");
  }

  private parseEscape(scratch: number[]): void {
    const ch = this.next();
    if (ch === undefined) throw this.error(JsonCode.eofString);
    switch (ch) {
      case 0x22:
      case 0x5c:
      case 0x2f:
        scratch.push(ch);
        return;
      case 0x62:
        scratch.push(0x08);
        return;
      case 0x66:
        scratch.push(0x0c);
        return;
      case 0x6e:
        scratch.push(0x0a);
        return;
      case 0x72:
        scratch.push(0x0d);
        return;
      case 0x74:
        scratch.push(0x09);
        return;
      case 0x75:
        this.parseUnicodeEscape(scratch);
        return;
      default:
        throw this.error(JsonCode.invalidEscape);
    }
  }

  private decodeHexEscape(): number {
    const slice = this.slice;
    if (this.index + 4 > slice.length) {
      this.index = slice.length;
      throw this.error(JsonCode.eofString);
    }
    let value = 0;
    let valid = true;
    for (let k = 0; k < 4; k++) {
      const digit = hexValue(slice[this.index + k] as number);
      if (digit < 0) valid = false;
      value = value * 16 + digit;
    }
    this.index += 4;
    if (!valid) throw this.error(JsonCode.invalidEscape);
    return value;
  }

  private peekOrEofInString(): number {
    const b = this.peek();
    if (b === undefined) throw this.error(JsonCode.eofString);
    return b;
  }

  private parseUnicodeEscape(scratch: number[]): void {
    const n = this.decodeHexEscape();
    if (n >= 0xdc00 && n <= 0xdfff) throw this.error(JsonCode.loneLeadingSurrogate);
    if (n < 0xd800 || n > 0xdbff) {
      pushCodePoint(n, scratch);
      return;
    }
    if (this.peekOrEofInString() !== 0x5c) {
      this.eat();
      throw this.error(JsonCode.unexpectedEndOfHexEscape);
    }
    this.eat();
    if (this.peekOrEofInString() !== 0x75) {
      this.eat();
      throw this.error(JsonCode.unexpectedEndOfHexEscape);
    }
    this.eat();
    const n2 = this.decodeHexEscape();
    if (n2 < 0xdc00 || n2 > 0xdfff) throw this.error(JsonCode.loneLeadingSurrogate);
    pushCodePoint(((n - 0xd800) << 10) + (n2 - 0xdc00) + 0x10000, scratch);
  }

  /// `ignore_str` after the opening quote (no UTF-8 check, escapes only checked for shape).
  ignoreStr(): void {
    const slice = this.slice;
    for (;;) {
      let i = this.index;
      while (i < slice.length) {
        const b = slice[i] as number;
        if (b === 0x22 || b === 0x5c || b < 0x20) break;
        i += 1;
      }
      this.index = i;
      if (i === slice.length) throw this.error(JsonCode.eofString);
      const b = slice[i] as number;
      if (b === 0x22) {
        this.index = i + 1;
        return;
      }
      if (b === 0x5c) {
        this.index = i + 1;
        const ch = this.next();
        if (ch === undefined) throw this.error(JsonCode.eofString);
        if (ch === 0x75) this.decodeHexEscape();
        else if (![0x22, 0x5c, 0x2f, 0x62, 0x66, 0x6e, 0x72, 0x74].includes(ch)) throw this.error(JsonCode.invalidEscape);
      } else {
        throw this.error(JsonCode.controlCharacter);
      }
    }
  }

  // Numbers.

  /// `parse_integer` (after a `-` when `positive` is false).
  parseInteger(positive: boolean): ParserNumber {
    const next = this.next();
    if (next === undefined) throw this.error(JsonCode.eofValue);
    if (next === 0x30) {
      const p = this.peekOrNull();
      if (p >= 0x30 && p <= 0x39) throw this.peekError(JsonCode.invalidNumber);
      return this.parseNumber(positive, 0n);
    }
    if (next < 0x31 || next > 0x39) throw this.error(JsonCode.invalidNumber);
    // Fast path: up to 15 digits fit a double exactly.
    const slice = this.slice;
    let small = next - 0x30;
    let count = 1;
    let i = this.index;
    for (;;) {
      const b = slice[i];
      if (b === undefined || b < 0x30 || b > 0x39) break;
      if (count === 15) break;
      small = small * 10 + (b - 0x30);
      count += 1;
      i += 1;
    }
    this.index = i;
    const after = slice[i];
    if (count < 15 || after === undefined || after < 0x30 || after > 0x39) {
      if (after !== 0x2e && after !== 0x65 && after !== 0x45) {
        if (positive) return { kind: "u64", value: small };
        return small === 0 ? { kind: "f64", value: -0 } : { kind: "i64", value: -small };
      }
    }
    let significand = BigInt(small);
    for (;;) {
      const p = this.peekOrNull();
      if (p < 0x30 || p > 0x39) return this.parseNumber(positive, significand);
      const grown = significand * 10n + BigInt(p - 0x30);
      if (grown > U64_MAX) return { kind: "f64", value: this.parseLongInteger(positive, significand) };
      this.eat();
      significand = grown;
    }
  }

  private parseNumber(positive: boolean, significand: bigint): ParserNumber {
    const p = this.peekOrNull();
    if (p === 0x2e) return { kind: "f64", value: this.parseDecimal(positive, significand, 0) };
    if (p === 0x65 || p === 0x45) return { kind: "f64", value: this.parseExponent(positive, significand, 0) };
    if (positive) return { kind: "u64", value: intValue(significand) };
    const negative = -significand;
    if (significand === 0n || negative < I64_MIN) return { kind: "f64", value: -Number(significand) };
    return { kind: "i64", value: intValue(negative) };
  }

  private parseLongInteger(positive: boolean, significand: bigint): number {
    let exponent = 0;
    for (;;) {
      const p = this.peekOrNull();
      if (p >= 0x30 && p <= 0x39) {
        this.eat();
        exponent += 1;
      } else if (p === 0x2e) return this.parseDecimal(positive, significand, exponent);
      else if (p === 0x65 || p === 0x45) return this.parseExponent(positive, significand, exponent);
      else return this.fromParts(positive, significand, exponent);
    }
  }

  private parseDecimal(positive: boolean, start: bigint, exponentBefore: number): number {
    this.eat();
    let significand = start;
    let exponentAfter = 0;
    for (;;) {
      const p = this.peekOrNull();
      if (p < 0x30 || p > 0x39) break;
      const grown = significand * 10n + BigInt(p - 0x30);
      if (grown > U64_MAX) return this.parseDecimalOverflow(positive, significand, exponentBefore + exponentAfter);
      this.eat();
      significand = grown;
      exponentAfter -= 1;
    }
    if (exponentAfter === 0) {
      if (this.peek() !== undefined) throw this.peekError(JsonCode.invalidNumber);
      throw this.peekError(JsonCode.eofValue);
    }
    const exponent = exponentBefore + exponentAfter;
    const p = this.peekOrNull();
    if (p === 0x65 || p === 0x45) return this.parseExponent(positive, significand, exponent);
    return this.fromParts(positive, significand, exponent);
  }

  private parseDecimalOverflow(positive: boolean, significand: bigint, exponent: number): number {
    for (;;) {
      const p = this.peekOrNull();
      if (p < 0x30 || p > 0x39) break;
      this.eat();
    }
    const p = this.peekOrNull();
    if (p === 0x65 || p === 0x45) return this.parseExponent(positive, significand, exponent);
    return this.fromParts(positive, significand, exponent);
  }

  private parseExponent(positive: boolean, significand: bigint, startingExp: number): number {
    this.eat();
    let positiveExp = true;
    const sign = this.peekOrNull();
    if (sign === 0x2b) this.eat();
    else if (sign === 0x2d) {
      this.eat();
      positiveExp = false;
    }
    const next = this.next();
    if (next === undefined) throw this.error(JsonCode.eofValue);
    if (next < 0x30 || next > 0x39) throw this.error(JsonCode.invalidNumber);
    let exp = next - 0x30;
    for (;;) {
      const p = this.peekOrNull();
      if (p < 0x30 || p > 0x39) break;
      this.eat();
      const digit = p - 0x30;
      if (exp * 10 + digit > I32_MAX) return this.parseExponentOverflow(positive, significand === 0n, positiveExp);
      exp = exp * 10 + digit;
    }
    const sum = positiveExp ? startingExp + exp : startingExp - exp;
    return this.fromParts(positive, significand, Math.max(I32_MIN, Math.min(I32_MAX, sum)));
  }

  private parseExponentOverflow(positive: boolean, zero: boolean, positiveExp: boolean): number {
    if (!zero && positiveExp) throw this.error(JsonCode.numberOutOfRange);
    for (;;) {
      const p = this.peekOrNull();
      if (p < 0x30 || p > 0x39) break;
      this.eat();
    }
    return positive ? 0 : -0;
  }

  /// serde_json's best-effort `f64_from_parts` (without `float_roundtrip`).
  private fromParts(positive: boolean, significand: bigint, start: number): number {
    let f = Number(significand);
    let exponent = start;
    for (;;) {
      const pow = POW10[Math.abs(exponent)];
      if (pow !== undefined) {
        if (exponent >= 0) {
          f *= pow;
          if (!Number.isFinite(f)) throw this.error(JsonCode.numberOutOfRange);
        } else {
          f /= pow;
        }
        break;
      }
      if (f === 0) break;
      if (exponent >= 0) throw this.error(JsonCode.numberOutOfRange);
      f /= 1e308;
      exponent += 308;
    }
    return positive ? f : -f;
  }

  /// `ignore_value`: skips one value without building it (no depth limit, numbers not range-checked).
  ignoreValue(): void {
    const frames: number[] = [];
    let enclosing: number | undefined;
    for (;;) {
      const peek = this.ws();
      if (peek === undefined) throw this.peekError(JsonCode.eofValue);
      let frame: number | undefined;
      switch (peek) {
        case 0x6e:
          this.eat();
          this.parseIdent("ull");
          break;
        case 0x74:
          this.eat();
          this.parseIdent("rue");
          break;
        case 0x66:
          this.eat();
          this.parseIdent("alse");
          break;
        case 0x2d:
          this.eat();
          this.ignoreInteger();
          break;
        case 0x22:
          this.eat();
          this.ignoreStr();
          break;
        case 0x5b:
        case 0x7b:
          if (enclosing !== undefined) frames.push(enclosing);
          enclosing = undefined;
          this.eat();
          frame = peek;
          break;
        default:
          if (peek >= 0x30 && peek <= 0x39) this.ignoreInteger();
          else throw this.peekError(JsonCode.expectedValue);
      }
      let acceptComma: boolean;
      if (frame !== undefined) acceptComma = false;
      else if (enclosing !== undefined) {
        frame = enclosing;
        enclosing = undefined;
        acceptComma = true;
      } else return;
      let current = frame;
      for (;;) {
        const b = this.ws();
        if (b === 0x2c && acceptComma) {
          this.eat();
          break;
        }
        if (b === 0x5d && current === 0x5b) {
          // close below
        } else if (b === 0x7d && current === 0x7b) {
          // close below
        } else if (b !== undefined) {
          if (acceptComma) {
            throw this.peekError(current === 0x5b ? JsonCode.expectedListCommaOrEnd : JsonCode.expectedObjectCommaOrEnd);
          }
          break;
        } else {
          throw this.peekError(current === 0x5b ? JsonCode.eofList : JsonCode.eofObject);
        }
        this.eat();
        const popped = frames.pop();
        if (popped === undefined) return;
        current = popped;
        acceptComma = true;
      }
      if (current === 0x7b) {
        const q = this.ws();
        if (q === 0x22) this.eat();
        else if (q === undefined) throw this.peekError(JsonCode.eofObject);
        else throw this.peekError(JsonCode.keyMustBeAString);
        this.ignoreStr();
        const c = this.ws();
        if (c === 0x3a) this.eat();
        else if (c === undefined) throw this.peekError(JsonCode.eofObject);
        else throw this.peekError(JsonCode.expectedColon);
      }
      enclosing = current;
    }
  }

  private ignoreInteger(): void {
    const b = this.next() ?? 0;
    if (b === 0x30) {
      const p = this.peekOrNull();
      if (p >= 0x30 && p <= 0x39) throw this.peekError(JsonCode.invalidNumber);
    } else if (b >= 0x31 && b <= 0x39) {
      for (;;) {
        const p = this.peekOrNull();
        if (p < 0x30 || p > 0x39) break;
        this.eat();
      }
    } else {
      throw this.error(JsonCode.invalidNumber);
    }
    const p = this.peekOrNull();
    if (p === 0x2e) this.ignoreDecimal();
    else if (p === 0x65 || p === 0x45) this.ignoreExponent();
  }

  private ignoreDecimal(): void {
    this.eat();
    let digits = false;
    for (;;) {
      const p = this.peekOrNull();
      if (p < 0x30 || p > 0x39) break;
      this.eat();
      digits = true;
    }
    if (!digits) throw this.peekError(JsonCode.invalidNumber);
    const p = this.peekOrNull();
    if (p === 0x65 || p === 0x45) this.ignoreExponent();
  }

  private ignoreExponent(): void {
    this.eat();
    const s = this.peekOrNull();
    if (s === 0x2b || s === 0x2d) this.eat();
    const b = this.next() ?? 0;
    if (b < 0x30 || b > 0x39) throw this.error(JsonCode.invalidNumber);
    for (;;) {
      const p = this.peekOrNull();
      if (p < 0x30 || p > 0x39) break;
      this.eat();
    }
  }

  // `serde_json::Value`.

  /// `Value::deserialize` (serde_json's `deserialize_any` with the `Value` visitor).
  parseValue(): unknown {
    const peek = this.ws();
    if (peek === undefined) throw this.peekError(JsonCode.eofValue);
    switch (peek) {
      case 0x6e:
        this.eat();
        this.parseIdent("ull");
        return null;
      case 0x74:
        this.eat();
        this.parseIdent("rue");
        return true;
      case 0x66:
        this.eat();
        this.parseIdent("alse");
        return false;
      case 0x2d:
        this.eat();
        return valueOfNumber(this.parseInteger(false));
      case 0x22:
        this.eat();
        return this.parseStr();
      case 0x5b: {
        this.enter();
        this.eat();
        const items: unknown[] = [];
        let error: unknown;
        try {
          const state = { first: true };
          while (this.hasNextElement(state)) items.push(this.parseValue());
        } catch (e) {
          error = e;
        }
        this.leave();
        if (error !== undefined) {
          try {
            this.endSeq();
          } catch {
            // the visitor's error wins
          }
          throw error;
        }
        this.endSeq();
        return items;
      }
      case 0x7b: {
        this.enter();
        this.eat();
        const entries = new Map<string, unknown>();
        let error: unknown;
        try {
          const state = { first: true };
          while (this.hasNextKey(state)) {
            this.eat();
            const key = this.parseStr();
            this.parseObjectColon();
            entries.set(key, this.parseValue());
          }
        } catch (e) {
          error = e;
        }
        this.leave();
        if (error !== undefined) {
          try {
            this.endMap();
          } catch {
            // the visitor's error wins
          }
          throw error;
        }
        this.endMap();
        return sortedObject(entries);
      }
      default:
        if (peek >= 0x30 && peek <= 0x39) return valueOfNumber(this.parseInteger(true));
        throw this.peekError(JsonCode.expectedValue);
    }
  }
}

function intValue(n: bigint): number | bigint {
  return n >= -9_007_199_254_740_991n && n <= 9_007_199_254_740_991n ? Number(n) : n;
}

function pushCodePoint(n: number, scratch: number[]): void {
  if (n < 0x80) scratch.push(n);
  else if (n < 0x800) scratch.push(0xc0 | (n >> 6), 0x80 | (n & 0x3f));
  else if (n < 0x10000) scratch.push(0xe0 | (n >> 12), 0x80 | ((n >> 6) & 0x3f), 0x80 | (n & 0x3f));
  else scratch.push(0xf0 | (n >> 18), 0x80 | ((n >> 12) & 0x3f), 0x80 | ((n >> 6) & 0x3f), 0x80 | (n & 0x3f));
}

/// A `serde_json::Value` number as this file represents it: safe integers as numbers, bigger integers as raw
/// JSON text, floats as numbers unless JavaScript would write them differently ([`F64`]).
export function valueOfNumber(n: ParserNumber): unknown {
  if (n.kind === "f64") return valueOfFloat(n.value);
  return typeof n.value === "number" ? n.value : JSON.rawJSON(n.value.toString());
}

/// An `f64` inside a `serde_json::Value` (see [`valueOfNumber`]).
export function valueOfFloat(f: number): unknown {
  // A fraction in [1e-5, 1e16): both write the same shortest digits in fixed notation.
  const abs = Math.abs(f);
  if (abs >= 1e-5 && abs < 1e16 && !Number.isInteger(f)) return f;
  if (Object.is(f, -0)) return new F64(-0);
  return formatF64(f) === JSON.stringify(f) ? f : new F64(f);
}

/// A `serde_json::Map` (a BTreeMap) from its entries: keys in UTF-8 byte order.
export function sortedObject(entries: Map<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [...entries.keys()].toSorted(compareUtf8)) {
    const value = entries.get(key);
    if (key === "__proto__") {
      Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
    } else {
      out[key] = value;
    }
  }
  return out;
}
