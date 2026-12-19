//! serde-exact request parsing: axum 0.8.9's `Json<T>` (serde_json 1.0.157 through serde_path_to_error 0.1.20),
//! `Query<T>` and `Form<T>` (serde_urlencoded 0.7.1), with serde_derive's (serde 1.0.230) visitors. A zod
//! schema stands for the Rust type; the error texts, their order (input order, missing fields last) and their
//! line/column are the Rust server's.
//!
//! ```ts
//! const NewTask = serde(z.object({ title: z.string(), due: datetime().nullish() }).strict(), { name: "NewTask" });
//! const body = deserializeJson(bytes, NewTask);  // throws SerdeError: `missing field `title` at line 1 column 2`
//! ```
//!
//! Rust → zod (zod shape keys ARE the wire names, in struct field order). Every builder outputs the value the
//! Rust type holds, as serde writes it, on every path (JSON body, query, form, `fromStr`, `fromValue`):
//!
//! | Rust                                      | zod                                                         |
//! |-------------------------------------------|-------------------------------------------------------------|
//! | `String`                                  | `z.string()` or `string()`                                  |
//! | `bool`                                    | `z.boolean()` or `bool()`                                   |
//! | `u8 u16 u32 i8 i16 i32`                   | `u8()` … `i32()`: a number                                  |
//! | `u64 usize i64 isize`                     | `u64()` … `isize()`: a number (beyond 2^53 the nearest double); exact: `u64Exact()`, `usizeExact()`, `i64Exact()`, `isizeExact()` give a `bigint` (`z.number().int()` alone is `i64`, `z.bigint()` is exact `i64`) |
//! | `f32` / `f64`                             | `f32()` / `f64Num()` (`z.number()` alone is `f64`)          |
//! | `Uuid`                                    | `uuid()` or `z.uuid()`: every form uuid parses (hyphenated, simple, braced, urn, any case), out lowercase hyphenated |
//! | `DateTime<Utc>`                           | `datetime()` or `z.iso.datetime()`: chrono's serde text in UTC, nanoseconds kept (0, 3, 6 or 9 digits), a leap second as `:60` |
//! | `DateTime<Utc>` bound to PostgreSQL       | `toDbPrecision(value)` (time.ts) or `datetimeDb()`: whole microseconds truncated toward 2000-01-01 as sqlx binds, leap second folded |
//! | `NaiveDate`                               | `naiveDate()`: `YYYY-MM-DD` (other years as chrono writes them: `+10000-01-01`, `-0001-12-31`) |
//! | `IpAddr`                                  | `ipAddr()`: Rust's `FromStr`, out as its `Display` (`2001:db8::1`, `::ffff:1.2.3.4`) |
//! | `char`, `PathBuf`                         | `char()`, `pathBuf()`                                       |
//! | `serde_json::Value`                       | `z.unknown()`, `z.any()`, `z.json()`, `value()` (json.ts `Value` shapes: keys sorted, F64, raw big ints) |
//! | `Option<T>`                               | `T.nullish()` (`.optional()`/`.nullable()` alike): missing or null → `undefined`; stages inside (`T.transform(f).nullish()`) are T's own `Deserialize` and see present values only |
//! | `Option<Option<T>>` (`deserialize_some`)  | `serde(T.nullish(), { doubleOption: true })`: missing → `undefined`, null → `null` |
//! | `#[serde(deserialize_with)] x: Option<T>` | `T.nullish().transform(hook)`: the hook runs for null (it gets `null`) and for values; missing is `missing field`, or with `serde(.., { default: true })` the default (`undefined`) without the hook |
//! | `#[serde(deserialize_with)]` checking `T` | `serde(T, { check: (v) => ... })`: errors placed where serde places a returned error (end of the object) |
//! | `#[serde(default)] x: T`                  | `T.default(x)` or `serde(T, { default: true })` (`Default`: 0, "", false, [], {}, None); for a struct-typed field `serde(Inner, { fieldDefault: true })`. Defaults never run the field's transforms |
//! | `#[serde(default)]` on a struct           | `serde(z.object({...}), { default: true })` or `{ containerDefault: true }`: its own missing fields default; a field of that struct type is still required |
//! | `Vec<T>`, `(A, B)`                        | `z.array(T)`, `z.tuple([A, B])`                             |
//! | `HashMap/BTreeMap<String, T>`             | `z.record(z.string(), T)` (output keys sorted); `BTreeMap<u32, T>`: `z.record(u32(), T)` |
//! | `struct X {..}`                           | `serde(z.object({...}), { name: "X" })` (texts say `struct X`; default name `Body`); recursive: `z.lazy` |
//! | `#[serde(deny_unknown_fields)]`           | `.strict()` / `z.strictObject`                              |
//! | `#[serde(flatten)] inner: Inner`          | `inner: serde(InnerSchema, { flatten: true })`              |
//! | unit-variant enum                         | `z.enum(["wire_a", "wire_b"])` (name: `serde(.., { name })`) |
//! | `#[serde(other)]` unit variant            | `serde(z.enum([..., "unknown"]), { other: "unknown" })`     |
//! | `#[serde(tag = "type")]`                  | `z.discriminatedUnion("type", [z.object({ type: z.literal("a"), ... }), ...])` |
//! | `#[serde(tag = "t", content = "c")]`      | `serde(z.discriminatedUnion("t", [z.object({ t: z.literal("a"), c: C })]), { tag: "t", content: "c" })` |
//! | `#[serde(untagged)]`                      | `z.union([...])`                                            |
//! | externally tagged enum with data          | `serde(z.union([z.literal("Unit"), z.object({ Variant: V }).strict()]), { external: true, name: "E" })` |
//! | a field with its own `Deserialize`        | `serde(z.unknown(), { custom: (value) => ... })`, throwing `SerdeError.custom(text)` |
//! | a string type with its own `FromStr`      | `serde(z.string(), { parse: (text) => ..., expecting: "..." })` |
//!
//! Entry points: [`deserializeJson`] (axum `Json`), [`deserializeQuery`] / [`queryFromUri`] (`Query`),
//! [`deserializeForm`] (`Form`), [`fromStr`] (`serde_json::from_str`), [`deserializeValue`] / [`fromValue`]
//! (`serde_json::from_value`). Zod checks (`.min`, `.regex`) do not run: serde never checked them.

import { z } from "zod";

import { JsonError, JsonReader, jsonPosition as position } from "../json.ts";
import { describeUuidError, parseUuid } from "../uuid.ts";
import { ChronoError, parseDateTime as chronoDateTime, parseDateTimeDb as chronoDateTimeDb, parseNaiveDate } from "./chrono.ts";
import { custom as customError, deserialize, JsonDe, pathText, Track, TrackedDe } from "./de.ts";
import { metaOf, type SerdeMeta, serdeTypeOf, stringParsers } from "./schema.ts";
import { parseIpAddr } from "../net.ts";
import { parsePairs, UrlDe } from "./urlencoded.ts";
import { ValueDe } from "./value.ts";

export type { IntName, SerdeMeta } from "./schema.ts";
export { formatUtc } from "./chrono.ts";
export { parsePairs, parseRustBool, parseRustFloat, parseRustInt } from "./urlencoded.ts";

/// serde_json's error categories (`io` never happens: bodies are buffered).
export type SerdeErrorKind = "syntax" | "data" | "eof" | "io";

/// A serde error. `message` is exactly what axum puts after its prefix (see [`REJECTION`]): serde_path_to_error's
/// `path: ` (when there is one) and serde_json's text with ` at line L column C` (urlencoded texts have none).
export class SerdeError extends Error {
  kind: SerdeErrorKind;
  /// serde_path_to_error's path (`ops[0].op`), empty at the root.
  path: string;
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

/// Adds `meta` to `schema`'s serde meta (see the table above).
export function serde<S extends z.ZodType>(schema: S, meta: SerdeMeta): S {
  return schema.meta({ serde: { ...metaOf(schema), ...meta } }) as S;
}

/// serde_json's line and column of byte `offset` (column = bytes since the line start).
export function jsonPosition(text: string | Uint8Array, offset: number): { line: number; column: number } {
  return position(text, offset);
}

// String types.

stringParsers.uuid.parse = (text) => {
  const parsed = parseUuid(text);
  if (typeof parsed === "string") return parsed;
  throw customError(`UUID parsing failed: ${describeUuidError(parsed)}`);
};
stringParsers.datetime.parse = (text) => chrono(chronoDateTime, text);
stringParsers.datetimeDb.parse = (text) => chrono(chronoDateTimeDb, text);

function chrono(parse: (text: string) => string, text: string): string {
  try {
    return parse(text);
  } catch (e) {
    if (e instanceof ChronoError) throw customError(e.message);
    throw e;
  }
}
stringParsers.date.parse = (text) => {
  try {
    return parseNaiveDate(text);
  } catch (e) {
    if (e instanceof ChronoError) throw customError(e.message);
    throw e;
  }
};
stringParsers.ip.parse = (text) => {
  const ip = parseIpAddr(text);
  if (ip !== null) return ip;
  throw customError("invalid IP address syntax");
};

/// chrono's `DateTime<Utc>` from text (`FromStr`), as serde writes it: UTC, every nanosecond (0, 3, 6 or 9
/// fraction digits), a leap second as `:60`. Throws `SerdeError` with chrono's text (`input contains invalid
/// characters`, …).
export function parseDateTime(text: string): string {
  return chronoOrSerde(chronoDateTime, text);
}

/// [`parseDateTime`] as the value reads back from PostgreSQL after sqlx bound it: whole microseconds (truncated
/// toward 2000-01-01), a leap second folded into the next second.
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

interface JsonOptions {
  /// Prefix errors with serde_path_to_error's path, as axum's `Json` does (default). `false` is plain
  /// `serde_json::from_slice`.
  paths?: boolean;
}

function toSerdeError(error: JsonError, path: string | undefined): SerdeError {
  const message = path === undefined ? error.message : `${path}: ${error.message}`;
  return new SerdeError(message, error.category, path ?? "", error.line, error.column);
}

/// axum's `Json<T>` body parse: serde_json through serde_path_to_error, then `Deserializer::end`.
export function deserializeJson<S extends z.ZodType>(bytes: Uint8Array, schema: S, options: JsonOptions = {}): z.output<S> {
  const type = serdeTypeOf(schema);
  const reader = new JsonReader(bytes);
  const track = new Track();
  const paths = options.paths ?? true;
  let value: unknown;
  try {
    value = deserialize(type, paths ? new TrackedDe(new JsonDe(reader), null, track) : new JsonDe(reader));
  } catch (e) {
    if (e instanceof JsonError) throw toSerdeError(e, paths ? pathText(track.path) : undefined);
    throw e;
  }
  try {
    reader.end();
  } catch (e) {
    if (e instanceof JsonError) throw toSerdeError(e, undefined);
    throw e;
  }
  return value as z.output<S>;
}

const encoder = new TextEncoder();

/// [`deserializeJson`] of a string (`serde_json::from_str`, without paths by default, e.g. for cursors).
export function deserializeJsonText<S extends z.ZodType>(text: string, schema: S, options: JsonOptions = {}): z.output<S> {
  return deserializeJson(encoder.encode(text), schema, { paths: options.paths ?? false });
}

/// `serde_json::from_str::<T>(text)`: plain serde_json (no serde_path_to_error path), errors with line and column.
/// For JSON stored as text (cursors, files, columns).
export function fromStr<S extends z.ZodType>(schema: S, text: string): z.output<S> {
  return deserializeJson(encoder.encode(text), schema, { paths: false });
}

/// `serde_json::from_value::<T>(value)` over json.ts `Value` shapes (what `parseJson` and `Db` give for json and
/// jsonb): objects are visited in key order, numbers keep their kind (`F64` is a float, so a stored `6.0` is
/// `invalid type: floating point `6.0`, expected u8`), a struct also reads from an array, and errors carry no
/// line, column or path.
export function deserializeValue<S extends z.ZodType>(value: unknown, schema: S): z.output<S> {
  try {
    return deserialize(serdeTypeOf(schema), new ValueDe(value)) as z.output<S>;
  } catch (e) {
    if (e instanceof JsonError) throw new SerdeError(e.message, e.category, "", e.line, e.column);
    throw e;
  }
}

/// [`deserializeValue`] with the schema first.
export function fromValue<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  return deserializeValue(value, schema);
}

function deserializePairs<S extends z.ZodType>(pairs: [string, string][], schema: S): z.output<S> {
  const type = serdeTypeOf(schema);
  const track = new Track();
  try {
    return deserialize(type, new TrackedDe(new UrlDe(pairs), null, track)) as z.output<S>;
  } catch (e) {
    if (e instanceof JsonError) {
      const path = pathText(track.path);
      throw new SerdeError(path === undefined ? e.message : `${path}: ${e.message}`, "data", path ?? "");
    }
    throw e;
  }
}

/// axum's `Query<T>` over the raw query string (without `?`): serde_urlencoded through serde_path_to_error.
export function deserializeQuery<S extends z.ZodType>(rawQuery: string, schema: S): z.output<S> {
  return deserializePairs(parsePairs(encoder.encode(rawQuery)), schema);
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
  return deserializePairs(parsePairs(bytes), schema);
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
/// `PathBuf` (a string; texts say `path string`).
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
