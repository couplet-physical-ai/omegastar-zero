// serde_json `Value` accessors for engine answers and webhooks. core's `parseJson` preserves integer precision.
// Integers remain exact through the supported `i64`/`u64` range. Fractions and exponents use `F64`.
// Thus `as_i64`, `as_u64` and `Number`'s `Display` match Rust behavior.
//
// Integers use `Int`: safe values are numbers and larger values are `bigint`.
// Rust `i64` and `u64` values retain every digit in `jsonText`, the database and template strings.

import { F64, formatF64, num } from "../../core/index.ts";

/** A Rust `i64`/`u64`: a number while it is exact, a `bigint` beyond 2^53. */
export type Int = number | bigint;

/** `big` as an [`Int`]. */
export function int(big: bigint): Int {
  return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
}

type Obj = Record<string, unknown>;

/** A raw JSON integer `parseJson` keeps exact (`JSON.rawJSON`), or `null`. */
function rawInteger(value: unknown): bigint | null {
  if (value === null || typeof value !== "object" || !JSON.isRawJSON(value)) return null;
  const text = (value as { rawJSON: string }).rawJSON;
  return /^-?\d+$/u.test(text) ? BigInt(text) : null;
}

/** `Value::is_object`. */
export function isObject(value: unknown): value is Obj {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof F64) &&
    !JSON.isRawJSON(value)
  );
}

/** `Value::get` with a string key: `undefined` when `value` is no object or lacks `key`. */
export function get(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

/** `Value::as_str`. */
export function asStr(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** `Value::as_array`. */
export function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

/** `Value::as_bool`. */
export function asBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

/** `Value::as_i64`: an integer within i64; never an `f64`, even a whole one such as `7.0`. */
export function asI64(value: unknown): Int | undefined {
  if (typeof value === "number") return Number.isInteger(value) ? value : undefined;
  const big = rawInteger(value);
  return big !== null && big >= I64_MIN && big <= I64_MAX ? int(big) : undefined;
}

/** `Value::as_u64`: a non-negative integer; never an `f64`. */
export function asU64(value: unknown): Int | undefined {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : undefined;
  const big = rawInteger(value);
  return big !== null && big >= 0n ? int(big) : undefined;
}

/** `Value::as_f64`: any number (`as u64 as f64` for a big integer). */
export function asF64(value: unknown): number | undefined {
  return isNumber(value) ? num(value) : undefined;
}

/** `Value::is_number`: a plain number, an `F64` or a raw big integer. */
export function isNumber(value: unknown): boolean {
  return typeof value === "number" || value instanceof F64 || rawInteger(value) !== null;
}

/** `Number`'s `Display` (`n.to_string()`): integers exactly, an `f64` in serde's form (`7.0`). */
export function numberText(value: unknown): string | undefined {
  if (typeof value === "number") {
    // A number not marked `F64` came from an integer (or from a value built in code).
    return Number.isInteger(value) && Math.abs(value) < 1e21 ? value.toFixed(0) : formatF64(value);
  }
  if (value instanceof F64) return formatF64(value.value);
  const big = rawInteger(value);
  return big === null ? undefined : big.toString();
}
