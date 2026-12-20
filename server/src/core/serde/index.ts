//! Request parsing as axum 0.8.9's `Json<T>`, `Query<T>` and `Form<T>` did it with serde.
//! zod 4 validates, and the glue in schema.ts gives it serde's rules: statuses, accepted inputs, decoded values.
//! A zod schema stands for the Rust type.
//!
//! Error texts are zod's, or our own where the glue raises them.
//! The glue raises missing, unknown and repeated fields, unknown variants, element counts, and refused query
//! values, uuids and dates.
//! Texts carry no line or column.
//!
//! The error is the one serde reported first: members in input order, then the missing fields.
//! Its path is serde_path_to_error's, so an unknown field names its key.
//! Buffered content is reported where the buffering started.
//! Flattened fields and internally tagged or untagged enums read buffered content.
//! A JSON syntax error has no path.
//!
//! ```ts
//! const NewTask = serde(z.object({ title: z.string(), due: datetime().nullish() }).strict(), { name: "NewTask" });
//! const body = deserializeJson(bytes, NewTask);  // throws SerdeError: "`title` is required"
//! ```
//!
//! Rust types and their zod schemas follow.
//! zod shape keys are the wire names, in struct field order.
//! Every builder outputs the value the Rust type holds, as serde writes it.
//! That holds on every path: JSON body, query, form, `fromStr` and `fromValue`.
//!
//! Numbers and text:
//! - `String`: `z.string()` or `string()`.
//! - `bool`: `z.boolean()` or `bool()`.
//! - `u8 u16 u32 i8 i16 i32`: `u8()` … `i32()`, a number.
//! - `u64 usize i64 isize`: `u64()` … `isize()`, a number, beyond 2^53 the nearest double.
//!   `u64Exact()`, `usizeExact()`, `i64Exact()` and `isizeExact()` give an exact `bigint`.
//!   `z.number().int()` alone is `i64`, and `z.bigint()` is exact `i64`.
//!
//! - `f32` / `f64`: `f32()` / `f64Num()`, and `z.number()` alone is `f64`.
//!
//! Strings with a format:
//! - `Uuid`: `uuid()` or `z.uuid()`.
//!   Every form uuid parses is read: hyphenated, simple, braced, urn, any case.
//!   The output is lowercase hyphenated.
//! - `DateTime<Utc>`: `datetime()` or `z.iso.datetime()`.
//!   The output is chrono's serde text in UTC, with nanoseconds kept in 0, 3, 6 or 9 digits.
//!   A leap second is written as `:60`.
//!
//! - `DateTime<Utc>` bound to PostgreSQL: `toDbPrecision(value)` (time.ts) or `datetimeDb()`.
//!   Whole microseconds are truncated toward 2000-01-01 as sqlx binds them, and a leap second is folded.
//! - `NaiveDate`: `naiveDate()`, written `YYYY-MM-DD`.
//!   Other years are written as chrono writes them: `+10000-01-01`, `-0001-12-31`.
//! - `IpAddr`: `ipAddr()`, read with Rust's `FromStr` rules.
//!   It is written as its `Display`: `2001:db8::1`, `::ffff:1.2.3.4`.
//! - `char`, `PathBuf`: `char()`, `pathBuf()`.
//!
//! Values and options:
//! - `serde_json::Value`: `z.unknown()`, `z.any()`, `z.json()` or `value()`.
//!   The output is json.ts `Value` shapes: keys sorted, F64, raw big ints.
//! - `Option<T>`: `T.nullish()`, and `.optional()` or `.nullable()` alike.
//!   Missing or null is `undefined`.
//!   Stages inside, as in `T.transform(f).nullish()`, are T's own `Deserialize` and see present values only.
//!
//! - `Option<Option<T>>` with `deserialize_some`: `serde(T.nullish(), { doubleOption: true })`.
//!   Missing is `undefined`, and null is `null`.
//! - `#[serde(deserialize_with)] x: Option<T>`: `T.nullish().transform(hook)`.
//!   The hook runs for null, where it gets `null`, and for values.
//!   Missing is an error, or with `serde(.., { default: true })` the default `undefined` without the hook.
//! - `#[serde(deserialize_with)]` checking `T`: `serde(T, { check: (v) => ... })`.
//!
//! Defaults:
//! - `#[serde(default)] x: T`: `T.default(x)` or `serde(T, { default: true })`.
//!   `Default` is 0, "", false, [], {} or None.
//!   For a struct-typed field use `serde(Inner, { fieldDefault: true })`.
//!   Defaults never run the field's transforms.
//! - `#[serde(default)]` on a struct: `serde(z.object({...}), { default: true })` or `{ containerDefault: true }`.
//!   Its own missing fields default, and a field of that struct type is still required.
//!
//! Containers:
//! - `Vec<T>`, `(A, B)`: `z.array(T)`, `z.tuple([A, B])`.
//! - `HashMap/BTreeMap<String, T>`: `z.record(z.string(), T)`, with output keys sorted.
//!   `BTreeMap<u32, T>` is `z.record(u32(), T)`.
//!
//! - `struct X {..}`: `z.object({...})`, and `serde(.., { name: "X" })` documents it.
//!   A recursive one uses `z.lazy` or getters.
//! - `#[serde(deny_unknown_fields)]`: `.strict()` or `z.strictObject`.
//! - `#[serde(flatten)] inner: Inner`: `inner: serde(InnerSchema, { flatten: true })`.
//!
//! Enums:
//! - A unit-variant enum: `z.enum(["wire_a", "wire_b"])`.
//! - A `#[serde(other)]` unit variant: `serde(z.enum([..., "unknown"]), { other: "unknown" })`.
//!
//! - `#[serde(tag = "type")]`: `z.discriminatedUnion("type", [z.object({ type: z.literal("a"), ... }), ...])`.
//! - `#[serde(tag = "t", content = "c")]`:
//!   `serde(z.discriminatedUnion("t", [z.object({ t: z.literal("a"), c: C })]), { tag: "t", content: "c" })`.
//! - `#[serde(untagged)]`: `z.union([...])`.
//!
//! - An externally tagged enum with data:
//!   `serde(z.union([z.literal("Unit"), z.object({ Variant: V }).strict()]), { external: true })`.
//!
//! Hooks:
//! - A field with its own `Deserialize`: `serde(z.unknown(), { custom: (value) => ... })`, throwing on a bad value.
//! - A string type with its own `FromStr`: `serde(z.string(), { parse: (text) => ... })`.
//!
//! Entry points:
//! - [`deserializeJson`] is axum's `Json`.
//! - [`deserializeQuery`] and [`queryFromUri`] are `Query`.
//! - [`deserializeForm`] is `Form`.
//! - [`fromStr`] is `serde_json::from_str`.
//! - [`deserializeValue`] and [`fromValue`] are `serde_json::from_value`.
//!
//! Zod checks such as `.min` and `.regex` do not run, because serde never checked them.

import { z } from "zod";

import { JsonError, jsonPosition as position, parseJsonBytesOrdered, parseJsonOrdered } from "../json.ts";
import { ChronoError, parseDateTime as chronoDateTime, parseDateTimeDb as chronoDateTimeDb } from "./chrono.ts";
import { skipIgnored } from "./lenient.ts";
import { decodeAs, metaOf, type Mode, PAIRS, readsInOrder, type SerdeMeta } from "./schema.ts";
import { parsePairs } from "./urlencoded.ts";

export type { IntName, SerdeMeta } from "./schema.ts";
export { formatUtc } from "./chrono.ts";
export { parsePairs, parseRustBool, parseRustFloat, parseRustInt } from "./urlencoded.ts";

/// The error categories.
/// `syntax` and `eof` are a 400: the body is not JSON, or an enum got a JSON type serde_json refused while peeking.
/// `data` is a 422: the value does not fit the type.
/// `io` never happens.
export type SerdeErrorKind = "syntax" | "data" | "eof" | "io";

/// A request that does not fit.
/// `message` is what axum puts after its prefix (see [`REJECTION`]): the path and the text.
/// The path comes as `ops[0].op: ` when there is one.
export class SerdeError extends Error {
  kind: SerdeErrorKind;
  /// serde_path_to_error's form of the path (`ops[0].op`), empty at the root.
  path: string;
  /// Position of a JSON syntax error (0 for the others).
  line: number;
  column: number;

  constructor(message: string, kind: SerdeErrorKind = "data", path = "", line = 0, column = 0) {
    super(message);
    this.name = "SerdeError";
    this.kind = kind;
    this.path = path;
    this.line = line;
    this.column = column;
  }

  /// serde's `Error::custom(message)`, for `custom` and `parse` hooks.
  static custom(message: string): SerdeError {
    return new SerdeError(message);
  }
}

/// axum's rejection texts and statuses: `${prefix}: ${error.message}`.
export const REJECTION = {
  /// `Json`: a data error (422).
  jsonData: { status: 422, prefix: "Failed to deserialize the JSON body into the target type" },
  /// `Json`: a syntax or EOF error (400).
  jsonSyntax: { status: 400, prefix: "Failed to parse the request body as JSON" },
  /// `Query` (400).
  query: { status: 400, prefix: "Failed to deserialize query string" },
  /// `Form` on GET/HEAD (400).
  form: { status: 400, prefix: "Failed to deserialize form" },
  /// `Form` with a body (422).
  formBody: { status: 422, prefix: "Failed to deserialize form body" },
} as const;

/// Adds `meta` to `schema`'s serde meta (see the list above).
export function serde<S extends z.ZodType>(schema: S, meta: SerdeMeta): S {
  return schema.meta({ serde: { ...metaOf(schema), ...meta } }) as S;
}

/// serde_json's line and column of byte `offset` (column = bytes since the line start).
export function jsonPosition(text: string | Uint8Array, offset: number): { line: number; column: number } {
  return position(text, offset);
}

/// chrono's `DateTime<Utc>` from text (`FromStr`), as serde writes it.
/// That is UTC, every nanosecond in 0, 3, 6 or 9 fraction digits, and a leap second as `:60`.
/// Throws `SerdeError` when chrono refuses the text.
export function parseDateTime(text: string): string {
  return chronoOrSerde(chronoDateTime, text);
}

/// [`parseDateTime`] as the value reads back from PostgreSQL after sqlx bound it.
/// That is whole microseconds truncated toward 2000-01-01, and a leap second folded into the next second.
export function parseDateTimeDb(text: string): string {
  return chronoOrSerde(chronoDateTimeDb, text);
}

function chronoOrSerde(parse: (text: string) => string, text: string): string {
  try {
    return parse(text);
  } catch (e) {
    if (e instanceof ChronoError) throw new SerdeError(e.message);
    throw e;
  }
}

// Entry points.

/// serde_path_to_error's text of a path: `a.b[0].c`.
function pathText(path: readonly PropertyKey[]): string {
  return path.map((p, i) => (typeof p === "number" ? `[${p}]` : i === 0 ? String(p) : `.${String(p)}`)).join("");
}

/// `input` decoded as `schema`'s Rust type; the first issue as a `SerdeError` (with its path when `paths`).
function decode<S extends z.ZodType>(schema: S, mode: Mode, input: unknown, paths: boolean): z.output<S> {
  const result = decodeAs(schema, mode, input);
  if (result.success) return result.data as z.output<S>;
  const issue = result.error.issues[0];
  if (issue === undefined) throw new SerdeError("the value does not fit the type");
  const path = pathText(issue.path);
  const kind = (issue as { params?: { status?: number } }).params?.status === 400 ? "syntax" : "data";
  throw new SerdeError(paths && path !== "" ? `${path}: ${issue.message}` : issue.message, kind, path);
}

interface JsonOptions {
  /// Prefix errors with their path, as axum's `Json` does (default). `false` is plain `serde_json::from_slice`.
  paths?: boolean;
}

/// axum's `Json<T>` body parse: the JSON text with serde_json's rules (json.ts, 400), then the type (422).
export function deserializeJson<S extends z.ZodType>(bytes: Uint8Array, schema: S, options: JsonOptions = {}): z.output<S> {
  let value: unknown;
  try {
    value = parseJsonBytesOrdered(bytes);
  } catch (e) {
    if (e instanceof JsonError) {
      // serde_json skipped these refusals inside an ignored value.
      const skipped = skipIgnored(bytes, e, schema, (parsed) => decode(schema, "text", parsed, options.paths ?? true));
      if (skipped !== undefined) return skipped.value as z.output<S>;
      // serde_json reads in text order, so a type error before the syntax error wins (422).
      const early = e.category === "data" ? undefined : dataErrorBefore(bytes, e, schema, options.paths ?? true);
      throw early ?? new SerdeError(e.message, e.category, "", e.line, e.column);
    }
    throw e;
  }
  return decode(schema, "text", value, options.paths ?? true);
}

/// The type error serde_json would meet before the syntax error `error`, if any.
/// serde_json reads structs and sequences member by member, so a complete member of the wrong type or an unknown
/// field (`deny_unknown_fields`) before the error is a 422. Enums and flattened structs buffer the whole value
/// and check it when it completes, so the syntax error wins inside one still open at the break.
/// A missing field or a short sequence counts only in a container that closed before the break.
function dataErrorBefore(bytes: Uint8Array, error: JsonError, schema: z.ZodType, paths: boolean): SerdeError | undefined {
  const text = validPrefix(bytes);
  let end = text.length;
  if (error.line > 0) {
    let start = 0;
    for (let line = 1; line < error.line; line += 1) start = text.indexOf("\n", start) + 1;
    // A syntax error's column counts the character it stopped at; an end of input's does not.
    end = Math.min(end, start + error.column - (error.category === "eof" ? 0 : 1));
  } else if (text.length === bytes.length) {
    return undefined;
  }
  const prefix = text.slice(0, Math.max(0, end));
  const closed = closePrefix(prefix) ?? { complete: prefix.trim(), withKey: undefined, open: undefined };
  const complete = typeError(closed.complete, schema, paths);
  if (complete !== undefined && metFirst(schema, complete, closed.open)) return complete;
  if (closed.withKey === undefined) return undefined;
  const key = typeError(closed.withKey, schema, paths);
  if (key === undefined || !key.message.includes("is not a known field")) return undefined;
  return metFirst(schema, key, closed.open) ? key : undefined;
}

/// Whether serde_json meets `error` before the break, given the path of the containers still `open` there
/// (`undefined` when none is).
function metFirst(schema: z.ZodType, error: SerdeError, open: readonly (string | number)[] | undefined): boolean {
  if (open === undefined) return true;
  const path = pathSegments(error.path);
  let shared = 0;
  while (shared < open.length && shared < path.length && open[shared] === path[shared]) shared += 1;
  // The error's own container closed at the break only when the prefix was closed for it.
  if (shared === path.length && /is required$|elements, got \d+$/.test(error.message)) return false;
  return shared === path.length ? readsInOrder(schema, path) : readsInOrder(schema, path.slice(0, shared + 1), false);
}

/// The text of `bytes` up to their first byte that is not UTF-8 (all of it when every byte is).
function validPrefix(bytes: Uint8Array): string {
  let at = 0;
  while (at < bytes.length) {
    const width = utf8Width(bytes, at);
    if (width === 0) break;
    at += width;
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, at));
}

/// The length of the well-formed UTF-8 character at `at` (RFC 3629 table), or 0.
function utf8Width(bytes: Uint8Array, at: number): number {
  const first = bytes[at] ?? 0;
  if (first < 0x80) return 1;
  const [width, low, high] =
    first >= 0xc2 && first <= 0xdf ? [2, 0x80, 0xbf]
    : first === 0xe0 ? [3, 0xa0, 0xbf]
    : first === 0xed ? [3, 0x80, 0x9f]
    : first >= 0xe1 && first <= 0xef ? [3, 0x80, 0xbf]
    : first === 0xf0 ? [4, 0x90, 0xbf]
    : first >= 0xf1 && first <= 0xf3 ? [4, 0x80, 0xbf]
    : first === 0xf4 ? [4, 0x80, 0x8f]
    : [0, 0, 0];
  if (width === 0 || at + width > bytes.length) return 0;
  const second = bytes[at + 1] ?? 0;
  if (second < low || second > high) return 0;
  for (let i = 2; i < width; i += 1) {
    const next = bytes[at + i] ?? 0;
    if (next < 0x80 || next > 0xbf) return 0;
  }
  return width;
}

/// serde_path_to_error's path text (`a.b[0].c`) as keys and indexes.
function pathSegments(path: string): (string | number)[] {
  return [...path.matchAll(/([^.[\]]+)|\[(\d+)\]/g)].map((m) => (m[2] === undefined ? (m[1] as string) : Number(m[2])));
}

/// The 422 `text` gets as `schema`, or `undefined` when it fits or cannot be read.
function typeError(text: string, schema: z.ZodType, paths: boolean): SerdeError | undefined {
  let value: unknown;
  try {
    value = parseJsonOrdered(text);
  } catch {
    return undefined;
  }
  try {
    decode(schema, "text", value, paths);
  } catch (e) {
    return e instanceof SerdeError && e.kind === "data" ? e : undefined;
  }
  return undefined;
}

/// `prefix` cut after the last complete member of its innermost open container, then closed (`complete`);
/// a string or container value that ends right before the break is complete.
/// `withKey` is the same plus the key that follows the cut in an object, read as `null`.
/// `open` is the path of the open containers below the root.
function closePrefix(prefix: string): { complete: string; withKey: string | undefined; open: (string | number)[] } | undefined {
  interface Open {
    char: string;
    cut: number;
    /// The end of a string or container member after the last comma, its members so far, the last key.
    end: number | undefined;
    count: number;
    key: string | undefined;
    colon: boolean;
    at: string | number;
  }
  const open: Open[] = [];
  let start = -1;
  for (let i = 0; i < prefix.length; i += 1) {
    const c = prefix[i];
    const top = open.at(-1);
    if (start >= 0) {
      if (c === "\\") i += 1;
      else if (c === '"') {
        if (top?.char === "{" && !top.colon) top.key = keyText(prefix.slice(start, i + 1));
        else if (top !== undefined) top.end = i + 1;
        start = -1;
      }
      continue;
    }
    if (c === '"') start = i;
    else if (c === "{" || c === "[") {
      const at = top === undefined ? "" : top.char === "[" ? top.count : (top.key ?? "");
      open.push({ char: c, cut: i + 1, end: undefined, count: 0, key: undefined, colon: false, at });
    } else if (c === "}" || c === "]") {
      open.pop();
      const parent = open.at(-1);
      if (parent !== undefined) parent.end = i + 1;
    } else if (c === ":" && top !== undefined) top.colon = true;
    else if (c === "," && top !== undefined) {
      Object.assign(top, { cut: i, end: undefined, count: top.count + 1, colon: false });
    }
  }
  const top = open.at(-1);
  if (top === undefined) return undefined;
  if (top.end !== undefined && prefix.slice(top.end).trim() === "") top.cut = top.end;
  const text = prefix.slice(0, top.cut);
  const close = open
    .toReversed()
    .map((o) => (o.char === "{" ? "}" : "]"))
    .join("");
  const comma = prefix[top.cut] === ",";
  // serde_json checks a key as soon as its string ends, before the colon.
  const key = top.char === "{" ? /^\s*("(?:[^"\\]|\\.)*")/.exec(prefix.slice(comma ? top.cut + 1 : top.cut)) : null;
  const withKey = key === null ? undefined : `${text}${comma ? "," : ""}${key[1] as string}:null${close}`;
  return { complete: text + close, withKey, open: open.slice(1).map((o) => o.at) };
}

/// A key's text from its JSON string, or the raw string when it does not read.
function keyText(quoted: string): string {
  try {
    return String(JSON.parse(quoted));
  } catch {
    return quoted;
  }
}

const encoder = new TextEncoder();

/// [`deserializeJson`] of a string (`serde_json::from_str`, without paths by default, e.g. for cursors).
export function deserializeJsonText<S extends z.ZodType>(text: string, schema: S, options: JsonOptions = {}): z.output<S> {
  return deserializeJson(encoder.encode(text), schema, { paths: options.paths ?? false });
}

/// `serde_json::from_str::<T>(text)`: plain serde_json (no path). For JSON stored as text (cursors, files).
export function fromStr<S extends z.ZodType>(schema: S, text: string): z.output<S> {
  return deserializeJson(encoder.encode(text), schema, { paths: false });
}

/// `serde_json::from_value::<T>(value)` over json.ts `Value` shapes.
/// Those are what `parseJson` and `Db` give for json and jsonb.
/// Numbers keep their kind: `F64` is a float, so a stored `6.0` does not fit a `u8`.
/// Errors carry no path.
export function deserializeValue<S extends z.ZodType>(value: unknown, schema: S): z.output<S> {
  return decode(schema, "value", value, false);
}

/// [`deserializeValue`] with the schema first.
export function fromValue<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  return deserializeValue(value, schema);
}

/// The pairs as an object (a repeated key keeps its last value), with the pairs themselves under `PAIRS`.
function pairsObject(pairs: [string, string][]): Record<string, string> {
  return Object.defineProperty(Object.fromEntries(pairs), PAIRS, { value: pairs });
}

/// axum's `Query<T>` over the raw query string (without `?`).
export function deserializeQuery<S extends z.ZodType>(rawQuery: string, schema: S): z.output<S> {
  return decode(schema, "url", pairsObject(parsePairs(rawQuery)), true);
}

/// axum's `Query::try_from_uri`: the query of `uri` (a path or a full URL).
export function queryFromUri<S extends z.ZodType>(uri: string, schema: S): z.output<S> {
  const q = uri.indexOf("?");
  if (q < 0) return deserializeQuery("", schema);
  const hash = uri.indexOf("#", q);
  return deserializeQuery(hash < 0 ? uri.slice(q + 1) : uri.slice(q + 1, hash), schema);
}

/// axum's `Form<T>` over the body bytes.
export function deserializeForm<S extends z.ZodType>(bytes: Uint8Array, schema: S): z.output<S> {
  return decode(schema, "url", pairsObject(parsePairs(bytes)), true);
}

// Builders: zod schemas that carry their Rust type.

const typed = <S extends z.ZodType>(schema: S, type: SerdeMeta["type"]): S => serde(schema, { type });

/// `u8`.
export const u8 = () => typed(z.number().int(), "u8");
/// `u16`.
export const u16 = () => typed(z.number().int(), "u16");
/// `u32`.
export const u32 = () => typed(z.number().int(), "u32");
/// `u64` (a plain number; exact up to 2^53).
export const u64 = () => typed(z.number(), "u64");
/// `usize`.
export const usize = () => typed(z.number(), "usize");
/// `i8`.
export const i8 = () => typed(z.number().int(), "i8");
/// `i16`.
export const i16 = () => typed(z.number().int(), "i16");
/// `i32`.
export const i32 = () => typed(z.number().int(), "i32");
/// `i64` (a plain number; exact up to 2^53).
export const i64 = () => typed(z.number(), "i64");
/// `isize`.
export const isize = () => typed(z.number(), "isize");
/// `i64`, exact: a `bigint` (JSON numbers beyond 2^53 are read exactly).
export const i64Exact = () => typed(z.bigint(), "i64");
/// `u64`, exact: a `bigint`.
export const u64Exact = () => typed(z.bigint(), "u64");
/// `usize`, exact: a `bigint`.
export const usizeExact = () => typed(z.bigint(), "usize");
/// `isize`, exact: a `bigint`.
export const isizeExact = () => typed(z.bigint(), "isize");
/// `f32`.
export const f32 = () => typed(z.number(), "f32");
/// `f64` (named so it does not clash with json.ts's `f64` marker).
export const f64Num = () => typed(z.number(), "f64");
/// `bool`.
export const bool = () => typed(z.boolean(), "bool");
/// `String`.
export const string = () => typed(z.string(), "string");
/// `char`.
export const char = () => typed(z.string(), "char");
/// `PathBuf` (a string).
export const pathBuf = () => serde(z.string(), { parse: (text) => text, expecting: "path string" });
/// `Uuid`.
export const uuid = () => typed(z.string(), "uuid");
/// `DateTime<Utc>` (output: the value as serde writes it: UTC, nanoseconds kept, AutoSi, leap second `:60`).
export const datetime = () => typed(z.string(), "datetime");
/// `DateTime<Utc>` as it reads back after sqlx bound it to PostgreSQL (output: UTC, whole microseconds).
export const datetimeDb = () => typed(z.string(), "datetimeDb");
/// `NaiveDate` (output: `YYYY-MM-DD`).
export const naiveDate = () => typed(z.string(), "date");
/// `IpAddr`.
export const ipAddr = () => typed(z.string(), "ip");
/// `serde_json::Value`.
export const value = () => typed(z.unknown(), "value");
