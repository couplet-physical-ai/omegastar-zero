// Shapes shared by the ERP operations: pages, money, references and the error with field messages.

import { z } from "zod";

import {
  DEFAULT_LIMIT,
  F64,
  MAX_LIMIT,
  OmzError,
  compareUtf8,
  decodeBase64UrlNoPad,
  deserializeJson,
  formatF64,
  jsonResponse,
  jsonText,
  num,
  serde,
  u64Exact,
} from "../../core/index.ts";
import { b64UrlNoPadEncode } from "./crypto.ts";

// A page of results; pass `next_cursor` back as `cursor` for the next one.
export interface Items<T> {
  items: T[];
  next_cursor: string | null;
}

// An amount in a currency. `amount` is a decimal string such as `"1250.00"`.
export interface Money {
  amount: string;
  currency: string;
}

export const MoneySchema = z.object({ amount: z.string(), currency: z.string() });

export function moneyOf(value: unknown, currency: string): Money {
  return { amount: decimal(asF64(value) ?? 0, 2), currency };
}

// `value` with `places` decimals, rounded as Rust's `{:.places$}` does (exactly, ties to even);
// `-0.00` is written as `0.00`.
export function decimal(value: number, places: number): string {
  const written = fixed(value, places);
  if (written.startsWith("-")) {
    const rest = written.slice(1);
    if ([...rest].every((c) => c === "0" || c === ".")) {
      return rest;
    }
  }
  return written;
}

// Rust's `format!("{value:.places$}")`.
function fixed(value: number, places: number): string {
  if (Number.isNaN(value)) {
    return "NaN";
  }
  if (!Number.isFinite(value)) {
    return value < 0 ? "-inf" : "inf";
  }
  const negative = value < 0 || Object.is(value, -0);
  const { mantissa, exponent } = parts(Math.abs(value));
  const scale = 10n ** BigInt(places);
  let digits: bigint;
  if (exponent >= 0) {
    digits = (mantissa << BigInt(exponent)) * scale;
  } else {
    const numerator = mantissa * scale;
    const denominator = 1n << BigInt(-exponent);
    const quotient = numerator / denominator;
    const twice = (numerator % denominator) * 2n;
    const up = twice > denominator || (twice === denominator && quotient % 2n === 1n);
    digits = up ? quotient + 1n : quotient;
  }
  let out = digits.toString();
  if (places > 0) {
    out = out.padStart(places + 1, "0");
    out = `${out.slice(0, out.length - places)}.${out.slice(out.length - places)}`;
  }
  return negative ? `-${out}` : out;
}

// A finite, non-negative double as `mantissa * 2^exponent`.
function parts(value: number): { mantissa: bigint; exponent: number } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const high = view.getUint32(0);
  const low = view.getUint32(4);
  const biased = (high >>> 20) & 0x7ff;
  const fraction = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
  if (biased === 0) {
    return { mantissa: fraction, exponent: -1074 };
  }
  return { mantissa: fraction | (1n << 52n), exponent: biased - 1075 };
}

// A decimal string from a request (`"12"`, `"-3.50"`) as a number; `null` when it is not one.
// Only ASCII digits, maybe none.
function plain(part: string): boolean {
  return /^[0-9]*$/u.test(part);
}

export function parseDecimal(input: string): number | null {
  const digits = input.trim();
  const unsigned = digits.startsWith("-") ? digits.slice(1) : digits;
  const dot = unsigned.indexOf(".");
  const whole = dot < 0 ? unsigned : unsigned.slice(0, dot);
  const fraction = dot < 0 ? "" : unsigned.slice(dot + 1);
  if (whole === "" || !plain(whole) || !plain(fraction) || (dot >= 0 && fraction === "")) {
    return null;
  }
  return Number(digits);
}

// `cursor`, `limit` and `q`, which every list takes. Both `Option`: a query's missing field reads as `undefined`.
export interface Paging {
  // At most 200; 50 when absent.
  limit?: number | null;
  // `next_cursor` of the previous page.
  cursor?: string | null;
}

// `struct Offset { o: u64 }`, the cursor's content.
const OffsetSchema = serde(z.object({ o: u64Exact() }), { name: "Offset" });

const U64_MAX = 2n ** 64n - 1n;

export function pagingLimit(paging: Paging): number {
  return Math.min(Math.max(paging.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
}

function badCursor(): OmzError {
  return OmzError.badRequest("invalid_cursor", "the cursor was not made by the server");
}

// The offset the cursor carries: `serde_json::from_slice::<Offset>` of its bytes, a `u64` kept exact.
export function pagingStart(paging: Paging): bigint {
  const cursor = paging.cursor;
  if (cursor === null || cursor === undefined || cursor === "") {
    return 0n;
  }
  try {
    return deserializeJson(decodeBase64UrlNoPad(cursor), OffsetSchema).o;
  } catch {
    throw badCursor();
  }
}

// The page of `rows`, fetched with one row more than the limit to tell whether another page follows.
export function pagingPage<T>(paging: Paging, start: bigint | number, rows: T[]): Items<T> {
  const limit = pagingLimit(paging);
  const more = rows.length > limit;
  const items = rows.slice(0, limit);
  const sum = BigInt(start) + BigInt(items.length);
  const next = sum > U64_MAX ? U64_MAX : sum;
  return {
    items,
    next_cursor: more ? b64UrlNoPadEncode(new TextEncoder().encode(jsonText({ o: next }))) : null,
  };
}

export type ErpErrorInit =
  | { kind: "Core"; error: OmzError }
  | { kind: "Invalid"; code: string; message: string; fields: Record<string, string> };

const INVALID_HINT = "Fix the fields named in error.fields and send the request again.";

// What an ERP operation fails with: a server error, or a validation error that names fields.
export class ErpError extends Error {
  readonly kind: "Core" | "Invalid";
  // The server error, for `Core`.
  readonly error: OmzError | null;
  // The code, for `Invalid`; empty for `Core`.
  readonly code: string;
  // Field to message, by field name, for `Invalid`; empty for `Core`.
  readonly fields: Record<string, string>;

  constructor(init: ErpErrorInit) {
    super(init.kind === "Core" ? init.error.message : init.message);
    this.name = "ErpError";
    this.kind = init.kind;
    if (init.kind === "Core") {
      this.error = init.error;
      this.code = "";
      this.fields = {};
    } else {
      this.error = null;
      this.code = init.code;
      this.fields = sorted(init.fields);
    }
  }

  // `From<Error>`.
  static fromCore(error: OmzError): ErpError {
    return new ErpError({ kind: "Core", error });
  }

  // A validation error naming one field.
  static field(field: string, message: string): ErpError {
    return new ErpError({
      kind: "Invalid",
      code: "erp_invalid",
      message: `${field}: ${message}`,
      fields: { [field]: message },
    });
  }

  status(): number {
    return this.error === null ? 422 : this.error.status();
  }

  // The JSON answer, as axum's `IntoResponse` wrote it.
  intoResponse(): Response {
    if (this.error !== null) {
      return this.error.toResponse();
    }
    return jsonResponse(
      { error: { code: this.code, fields: this.fields, hint: INVALID_HINT, message: this.message } },
      422,
    );
  }
}

function sorted(fields: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(fields).toSorted(compareUtf8)) {
    out[key] = fields[key] ?? "";
  }
  return out;
}

// `"To Receive and Bill"` as `to_receive_and_bill`.
export function snake(input: string): string {
  return input
    .split(/[^A-Za-z0-9]/u)
    .filter((word) => word !== "")
    .map((word) => word.toLowerCase())
    .join("_");
}

// `draft`, `submitted` or `cancelled` from Frappe's `docstatus`.
export function state(docstatus: unknown): "draft" | "submitted" | "cancelled" {
  const status = asI64(docstatus) ?? 0;
  if (status === 1) {
    return "submitted";
  }
  if (status === 2) {
    return "cancelled";
  }
  return "draft";
}

export function text(doc: unknown, field: string): string {
  const value = get(doc, field);
  if (typeof value === "string") {
    return value;
  }
  return numberText(value) ?? "";
}

export function optional(doc: unknown, field: string): string | null {
  const found = text(doc, field);
  return found === "" ? null : found;
}

export function flag(doc: unknown, field: string): boolean {
  return (asI64(get(doc, field)) ?? 0) !== 0;
}

export function number(doc: unknown, field: string): string {
  const value = asF64(get(doc, field)) ?? 0;
  const trimmed = decimal(value, 3).replace(/0+$/u, "").replace(/\.+$/u, "");
  return trimmed === "" || trimmed === "-" ? "0" : trimmed;
}

// A JSON value follows `serde_json::Value` and core's `parseJson` behavior.
// Integers above 2^53 remain raw JSON text. Fractional and exponent numbers use `F64`.
// Object keys use byte order.
export type Json = null | boolean | number | bigint | F64 | RawJSON | string | Json[] | readonly Json[] | JsonMap;
export interface JsonMap {
  [key: string]: Json;
}

// `Value::is_object`: a JSON object, not an array, an `F64` or raw number text.
export function isMap(value: unknown): value is JsonMap {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof F64) &&
    !JSON.isRawJSON(value)
  );
}

// `value.get(key)` of a JSON object; `undefined` for anything else or a missing key.
export function get(value: unknown, key: string): Json | undefined {
  return isMap(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

// `Value::is_number`.
export function isNumber(value: unknown): value is number | F64 | RawJSON {
  return typeof value === "number" || value instanceof F64 || JSON.isRawJSON(value);
}

// serde_json's `Value::as_f64`: any number.
export function asF64(value: unknown): number | null {
  return isNumber(value) ? num(value) : null;
}

// serde_json's `Value::as_i64`: an integer that fits an i64; a float never is one.
export function asI64(value: unknown): number | null {
  if (typeof value === "number") return Number.isInteger(value) && Math.abs(value) <= 2 ** 63 ? value : null;
  if (JSON.isRawJSON(value)) {
    const big = BigInt(value.rawJSON);
    return big >= -(2n ** 63n) && big < 2n ** 63n ? Number(big) : null;
  }
  return null;
}

// serde_json's `Value::as_u64`: a non-negative integer.
export function asU64(value: unknown): number | null {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : null;
  if (JSON.isRawJSON(value)) return value.rawJSON.startsWith("-") ? null : Number(value.rawJSON);
  return null;
}

// A JSON number as serde_json displays it (`Value::to_string`); `null` for anything else.
export function numberText(value: unknown): string | null {
  if (typeof value === "number") return jsonNumber(value);
  if (value instanceof F64) return formatF64(value.value);
  if (JSON.isRawJSON(value)) return value.rawJSON;
  return null;
}

// A plain number as serde_json displays it: an integer plainly, anything else as an `f64`.
export function jsonNumber(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < 2 ** 64) {
    return BigInt(value).toString();
  }
  return formatF64(value);
}

/** `form_urlencoded::byte_serialize(value)` with `+` turned into `%20`: one path segment of an app link. */
export function formSegment(value: string): string {
  return new URLSearchParams([["", value]]).toString().slice(1).replaceAll("+", "%20");
}

/**
 * `url.path_segments_mut()?.pop_if_empty().extend(segments)` on a copy of `base`.
 * Returns `null` when the URL cannot take a path.
 * The URL parser percent-encodes each segment. For special schemes, `%`, `/`, and `\` are escaped first.
 * Those characters are data within a segment, not syntax.
 */
export function extendPath(base: URL, segments: readonly string[]): URL | null {
  const url = new URL(base.href);
  if (!url.href.slice(url.protocol.length).startsWith("/")) return null;
  const special = SPECIAL_SCHEMES.has(url.protocol);
  let path = url.pathname;
  if (path.endsWith("/")) path = path.slice(0, -1);
  for (const segment of segments) {
    if (segment === "." || segment === "..") continue;
    const escaped = segment.replaceAll("%", "%25").replaceAll("/", "%2F");
    path += `/${special ? escaped.replaceAll("\\", "%5C") : escaped}`;
  }
  url.pathname = path === "" ? "/" : path;
  return url;
}

const SPECIAL_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:", "file:"]);
