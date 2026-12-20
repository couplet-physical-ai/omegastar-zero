// Checks values against field kinds and storage classes.
//
// Rust's `Result<T, Bad>` is returned as `Outcome<T>` (`{ ok: true, value } | { ok: false, error: Bad }`),
// as the callers branch on it or convert it. `badError(bad)` is `From<Bad> for Error` (400 invalid_input),
// and `orThrow(outcome)` unwraps or throws that error, like `?` does in a handler.
//
// Dates and datetimes go through core's chrono-grammar gates on Temporal (`parseYmd`, `parseRfc3339Strict`,
// `timestampFromNanos`; no JS `Date`), so fractional seconds keep all nine digits. UUIDs are parsed as the `uuid` crate accepts them and returned
// hyphenated in lower case.
//
// Numbers come in every form a `serde_json::Value` number takes here (see `jsonNumber` in spec.ts): plain
// numbers, core's `F64` (a float, `1.0` included) and raw JSON integers beyond 2^53. Checked values keep
// their form, so `1.0` stays a float and big integers stay exact.

import { UUID } from "uuidv7";

import {
  parseJson as parseSerdeJson,
  parseRfc3339Strict,
  parseRustInt,
  parseYmd,
  timestampFromNanos,
} from "../../../core/index.ts";
import type { ModuleError } from "../error.ts";
import { invalidInput } from "../error.ts";
import type { ApiSpec, Class, FieldKind } from "./spec.ts";
import {
  asF64,
  asI64,
  canonical,
  charCount,
  floatJson,
  intJson,
  isJsonNumber,
  kindClass,
  kindSequence,
  own,
  put,
  rustF64,
  sortedKeys,
} from "./spec.ts";

/** A value that does not fit: where and why. */
export interface Bad {
  path: string;
  reason: string;
}

/** `Bad::at`. */
export function badAt(path: string, reason: string): Bad {
  return { path, reason };
}

/** `Bad::at` under the Rust name. */
export const Bad = { at: badAt } as const;

/** `From<Bad> for Error`: `400 invalid_input` naming the path. */
export function badError(bad: Bad): ModuleError {
  return invalidInput(bad.path, bad.reason);
}

/** A Rust `Result<T, Bad>`. */
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: Bad };

function ok<T>(value: T): Outcome<T> {
  return { ok: true, value };
}

function err<T>(path: string, reason: string): Outcome<T> {
  return { ok: false, error: badAt(path, reason) };
}

/** The value, or throws the `400 invalid_input` the bad value converts into (Rust's `?`). */
export function orThrow<T>(outcome: Outcome<T>): T {
  if (outcome.ok) return outcome.value;
  throw badError(outcome.error);
}

/** Whether a body is a new record or a partial update. */
export type Mode = "create" | "patch";
export const Mode = { Create: "create", Patch: "patch" } as const satisfies Record<string, Mode>;

/** What `$actor`, `$now` and `$today` stand for in one write. */
export interface Ctx {
  /** The acting person's id, if any. */
  actor: string | null;
  /** `DateTime<Utc>`: nanoseconds since the epoch (core's `nowNanos()` / `timestampNanos(text)`). */
  now: bigint;
}

/**
 * Checks a non-null value against its field kind and returns it in stored form
 * (UUIDs lower-case, datetimes in UTC).
 */
export function check(path: string, kind: FieldKind, value: unknown): Outcome<unknown> {
  if (kind.type === "array") {
    if (!Array.isArray(value)) return err(path, "must be an array");
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = check(`${path}[${i}]`, kind.items, value[i]);
      if (!item.ok) return item;
      out.push(item.value);
    }
    return ok(out);
  }
  const checked = checkClass(path, kindClass(kind), value);
  if (!checked.ok) return checked;
  const bad = limits(path, kind, checked.value);
  return bad === undefined ? checked : { ok: false, error: bad };
}

/** Checks a value against the storage class of a column only (query conditions, cursors). */
export function checkClass(path: string, c: Class, value: unknown): Outcome<unknown> {
  const text = typeof value === "string" ? value : undefined;
  let out: unknown;
  switch (c) {
    case "json":
      return ok(canonical(value));
    case "text":
      out = text;
      break;
    case "int": {
      // `value.as_i64().map(Value::from)`: never a float, not even `1.0`.
      const int = asI64(value);
      out = int === undefined ? undefined : intJson(int);
      break;
    }
    case "num":
      // `value.is_number().then(|| value.clone())`: the number as it came (integer or float).
      out = isJsonNumber(value) ? value : undefined;
      break;
    case "bool":
      out = typeof value === "boolean" ? value : undefined;
      break;
    case "date":
      out = text !== undefined && isNaiveDate(text) ? text : undefined;
      break;
    case "time":
      // `DateTime::parse_from_rfc3339` then `utc(t.with_timezone(&Utc))`.
      out = text === undefined ? undefined : parseRfc3339Strict(text);
      break;
    case "uuid":
      out = text === undefined ? undefined : parseUuid(text);
      break;
  }
  return out === undefined ? err(path, expected(c)) : ok(out);
}

/** Parses a query-string value into the JSON value of its class. */
export function parseText(path: string, c: Class, text: string): Outcome<unknown> {
  let value: unknown;
  switch (c) {
    case "int":
      value = parseI64(text);
      break;
    case "num":
      value = parseF64(text);
      break;
    case "bool":
      value = text === "true" ? true : text === "false" ? false : undefined;
      break;
    case "json":
      value = parseJson(text);
      break;
    case "text":
    case "date":
    case "time":
    case "uuid":
      value = text;
      break;
  }
  if (value === undefined) return err(path, expected(c));
  return checkClass(path, c, value);
}

/** Rust `str::parse::<i64>` (core's `parseRustInt`) then `Value::from`: exact (raw JSON beyond 2^53). */
function parseI64(text: string): unknown {
  const parsed = parseRustInt(text, "i64");
  return typeof parsed === "bigint" ? intJson(parsed) : undefined;
}

/**
 * Rust `str::parse::<f64>` followed by `Number::from_f64` (finite values only): always a float Number, so
 * `5` becomes `5.0` (core's `F64`).
 */
function parseF64(text: string): unknown {
  if (!/^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? floatJson(value) : undefined;
}

/**
 * `serde_json::from_str::<Value>` (core's `parseJson`: sorted keys, floats and big integers as serde holds
 * them, out-of-range numbers refused); also refuses lone surrogates and nesting deeper than 127 levels.
 */
function parseJson(text: string): unknown {
  let value: unknown;
  try {
    value = parseSerdeJson(text);
  } catch {
    return undefined;
  }
  return fitsSerdeJson(value, 0) ? canonical(value) : undefined;
}

const LONE_SURROGATE = /\p{Cs}/u;

function fitsSerdeJson(value: unknown, depth: number): boolean {
  if (typeof value === "string") return !LONE_SURROGATE.test(value);
  if (value === null || typeof value !== "object" || isJsonNumber(value)) return true;
  if (depth + 1 >= 128) return false;
  if (Array.isArray(value)) return value.every((item) => fitsSerdeJson(item, depth + 1));
  const object = value as Record<string, unknown>;
  return Object.keys(object).every(
    (key) => !LONE_SURROGATE.test(key) && fitsSerdeJson(object[key], depth + 1),
  );
}

function expected(c: Class): string {
  switch (c) {
    case "text":
      return "must be a string";
    case "int":
      return "must be an integer";
    case "num":
      return "must be a number";
    case "bool":
      return "must be true or false";
    case "date":
      return "must be a date (YYYY-MM-DD)";
    case "time":
      return "must be an RFC 3339 datetime";
    case "uuid":
      return "must be a UUID";
    case "json":
      return "must be JSON";
  }
}

function limits(path: string, kind: FieldKind, value: unknown): Bad | undefined {
  switch (kind.type) {
    case "string":
    case "text": {
      const length = typeof value === "string" ? charCount(value) : 0;
      if (kind.max !== undefined && kind.max !== null && length > kind.max) {
        return badAt(path, `must be at most ${kind.max} characters`);
      }
      return undefined;
    }
    case "integer":
      // `value.as_i64().unwrap_or_default()`, compared exactly with the `i64` bounds.
      return range(path, asI64(value) ?? 0n, kind.min, kind.max, (n) => String(n));
    case "number":
      // `value.as_f64().unwrap_or_default()`.
      return range(path, asF64(value) ?? 0, kind.min, kind.max, (n) => rustF64(Number(n)));
    case "enum":
      return typeof value === "string" && kind.values.includes(value)
        ? undefined
        : badAt(path, `must be one of ${kind.values.join(", ")}`);
    case "boolean":
    case "date":
    case "datetime":
    case "ref":
    case "person":
    case "json":
    case "array":
      return undefined;
  }
}

function range(
  path: string,
  number: number | bigint,
  min: number | bigint | undefined | null,
  max: number | bigint | undefined | null,
  show: (n: number | bigint) => string,
): Bad | undefined {
  if (min !== undefined && min !== null && number < min) return badAt(path, `must be at least ${show(min)}`);
  if (max !== undefined && max !== null && number > max) return badAt(path, `must be at most ${show(max)}`);
  return undefined;
}

/**
 * Checks a create or patch body against the spec.
 * A create gets defaults and must hold every required field.
 * A patch may set optional fields to null.
 * Sequence fields are refused on create and passed through on patch,
 * where the writer compares them with the stored value.
 * The result lists the fields in sorted order, as serde_json's map does.
 */
export function record(
  spec: ApiSpec,
  input: Record<string, unknown>,
  mode: Mode,
  ctx: Ctx,
): Outcome<Record<string, unknown>> {
  const unknownKey = sortedKeys(input).find((key) => own(spec.fields, key) === undefined);
  if (unknownKey !== undefined) return err(unknownKey, "is not a field of this API");
  const out: Record<string, unknown> = {};
  for (const name of sortedKeys(spec.fields)) {
    const field = own(spec.fields, name);
    if (field === undefined) continue;
    const raw = own(input, name);
    const given = raw === null || raw === undefined ? undefined : raw;
    const sequence = kindSequence(field) !== undefined;
    let value: unknown;
    if (given !== undefined) {
      if (mode === "create" && sequence) {
        return err(name, "is assigned by the server (sequence); leave it out");
      }
      const checked = check(name, field, given);
      if (!checked.ok) return checked;
      value = checked.value;
    } else if (mode === "create") {
      if (field.default !== undefined && field.default !== null) {
        value = resolve(field.default, ctx);
      } else if (field.required && !sequence) {
        return err(name, "is required");
      } else {
        continue;
      }
    } else if (!Object.hasOwn(input, name)) {
      continue;
    } else if (field.required) {
      return err(name, "is required and cannot be cleared");
    } else {
      value = null;
    }
    put(out, name, value);
  }
  return ok(out);
}

function resolve(value: unknown, ctx: Ctx): unknown {
  switch (value) {
    case "$actor":
      return ctx.actor === null ? null : (parseUuid(ctx.actor) ?? ctx.actor);
    case "$now":
      return timestampFromNanos(ctx.now);
    case "$today":
      return dateString(ctx.now);
    default:
      return canonical(value);
  }
}

// `UUID.parse` accepts the simple, hyphenated, braced, and URN forms accepted by `Uuid::parse_str`, in any case.
// The v03-libs report's section 12 checked 590 cases against Rust.
// It prints hyphenated lowercase text.

/** `Uuid::parse_str(text).map(|id| id.to_string())`; `undefined` where it failed. */
export function parseUuid(text: string): string | undefined {
  try {
    return UUID.parse(text).toString();
  } catch {
    return undefined;
  }
}

// Dates and datetimes: core's chrono-grammar gates on Temporal (v03-libs REPORT section 12).

/** `NaiveDate::parse_from_str(text, "%Y-%m-%d").is_ok()`. */
export function isNaiveDate(text: string): boolean {
  return parseYmd(text) !== undefined;
}

/** `ctx.now.date_naive().to_string()`: `YYYY-MM-DD`. */
export function dateString(now: bigint): string {
  return timestampFromNanos(now).split("T")[0] as string;
}
