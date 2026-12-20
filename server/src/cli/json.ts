// The CLI uses the `serde_json::Value` accessors from core.
// Server and CLI share one implementation.
// `Value::to_string` maps to `jsonText(sortKeys(v))`.
// `serde_json::to_string_pretty` maps to `jsonTextPretty(sortKeys(v))`.
// `serde_json` sorts object keys by UTF-8 bytes because `preserve_order` is disabled.
// `compareUtf8` provides that ordering.

import { compareUtf8, F64, f64, formatF64, JsonError, parseJson, parseJsonBytes } from "../core/json.ts";

// Server and CLI use one float type, formatter, and parser.
// Core's `F64` represents a Rust `f64`.
// Its text differs from JavaScript for values like `1.0`, `1e+17`, and `-0.0`.
// `formatF64` uses zmij's formatting, as `serde_json` does.
// `parseJson` and `parseJsonBytes` throw `JsonError` with serde_json's Display text.
export { F64, f64, formatF64, JsonError, parseJson, parseJsonBytes };

export type JsonObject = { [key: string]: Json };
/**
 * A serde_json `Value`. Integers are plain numbers; beyond 2^53 core's parser keeps them as `JSON.rawJSON`
 * text (a `bigint` built by hand works too). Floats are plain numbers when JavaScript prints them as
 * serde_json does, else an `F64`.
 */
export type Json = null | boolean | number | bigint | RawJSON | F64 | string | Json[] | JsonObject;

const U64_MAX = 18446744073709551615n;
const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;
const INTEGER_TEXT = /^-?(?:0|[1-9][0-9]*)$/;

/** `Value::is_object`. */
export function isObject(value: unknown): value is JsonObject {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof F64) &&
    !(value instanceof Map) &&
    !JSON.isRawJSON(value)
  );
}

/** The keys of a `Map<String, Value>` in `BTreeMap` order; `undefined` fields (absent from a `Value`) left out. */
export function keysOf(object: JsonObject): string[] {
  return Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .toSorted(compareUtf8);
}

/** `Value::get`: a key of an object, or an index of an array. */
export function get(value: unknown, key: string | number): Json | undefined {
  if (typeof key === "number") {
    return Array.isArray(value) ? (value[key] as Json | undefined) : undefined;
  }
  if (isObject(value) && Object.hasOwn(value, key)) {
    return value[key];
  }
  return undefined;
}

/** `Value::pointer` (RFC 6901), as serde_json resolves it. */
export function pointer(value: unknown, path: string): Json | undefined {
  if (path === "") {
    return value as Json;
  }
  if (!path.startsWith("/")) {
    return undefined;
  }
  let target: unknown = value;
  for (const raw of path.slice(1).split("/")) {
    const token = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (isObject(target)) {
      target = get(target, token);
    } else if (Array.isArray(target)) {
      if (token.startsWith("+") || (token.startsWith("0") && token.length !== 1) || !/^\d+$/.test(token)) {
        return undefined;
      }
      target = target[Number(token)];
    } else {
      return undefined;
    }
    if (target === undefined) {
      return undefined;
    }
  }
  return target as Json;
}

/** `Value::as_str`. */
export function asStr(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** `Value::as_array`. */
export function asArray(value: unknown): Json[] | undefined {
  return Array.isArray(value) ? (value as Json[]) : undefined;
}

/** `Value::as_object`. */
export function asObject(value: unknown): JsonObject | undefined {
  return isObject(value) ? value : undefined;
}

/** `Value::as_bool`. */
export function asBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/** `Value::is_null` (also true for an absent value). */
export function isNull(value: unknown): boolean {
  return value === null || value === undefined;
}

/** The JSON text of a number core's parsers keep as `JSON.rawJSON` (a big integer), else undefined. */
function rawNumber(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !JSON.isRawJSON(value)) {
    return undefined;
  }
  const text = value.rawJSON;
  return text.length > 0 && /^-?[0-9]/.test(text) ? text : undefined;
}

/** Whether `value` is a JSON number. */
export function isNumber(value: unknown): value is number | bigint | F64 | RawJSON {
  return typeof value === "number" || typeof value === "bigint" || value instanceof F64 || rawNumber(value) !== undefined;
}

/** The exact value of a JSON integer (not a float), also past 2^53; undefined for anything else. */
export function integerOf(value: unknown): bigint | undefined {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? BigInt(value) : undefined;
  }
  const raw = rawNumber(value);
  return raw !== undefined && INTEGER_TEXT.test(raw) ? BigInt(raw) : undefined;
}

/** `Value::as_i64` (as a number; big values lose precision). */
export function asI64(value: unknown): number | undefined {
  const big = integerOf(value);
  return big !== undefined && big >= I64_MIN && big <= I64_MAX ? Number(big) : undefined;
}

/** `Value::as_u64` (as a number; big values lose precision). */
export function asU64(value: unknown): number | undefined {
  const big = integerOf(value);
  return big !== undefined && big >= 0n && big <= U64_MAX ? Number(big) : undefined;
}

/** `Value::as_f64`: any number as f64. */
export function asF64(value: unknown): number | undefined {
  if (value instanceof F64) {
    return value.value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  const raw = rawNumber(value);
  if (raw !== undefined) {
    return Number(raw);
  }
  return typeof value === "number" ? value : undefined;
}

/** `Value::eq`: structural equality, where an integer never equals a float (`1 != 1.0`). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (isNumber(a) || isNumber(b)) {
    if (!isNumber(a) || !isNumber(b)) {
      return false;
    }
    const intA = integerOf(a);
    const intB = integerOf(b);
    const floatA = a instanceof F64 || intA === undefined;
    const floatB = b instanceof F64 || intB === undefined;
    if (floatA !== floatB) {
      return false;
    }
    if (floatA) {
      return asF64(a) === asF64(b);
    }
    return intA === intB;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, i) => jsonEqual(item, b[i]));
  }
  if (isObject(a) || isObject(b)) {
    if (!isObject(a) || !isObject(b)) {
      return false;
    }
    const left = keysOf(a);
    const right = keysOf(b);
    return left.length === right.length && left.every((key, i) => key === right[i] && jsonEqual(a[key], b[key]));
  }
  return (a ?? null) === (b ?? null);
}
