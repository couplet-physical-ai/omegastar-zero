//! Query and form pairs, read with `URLSearchParams` (WHATWG urlencoded parsing, as form_urlencoded 1.2 did).
//! Rust's `FromStr` rules for the primitives serde_urlencoded reads from them.
//! The refusal texts are our own.

import type { IntName } from "./schema.ts";

const lossy = new TextDecoder("utf-8", { ignoreBOM: true });

/// `form_urlencoded::parse`: the name/value pairs (`+` is a space, `%XX` a byte, lossy UTF-8), empty pieces
/// skipped.
export function parsePairs(input: Uint8Array | string): [string, string][] {
  // A leading `&`: URLSearchParams strips one leading `?`, form_urlencoded does not.
  return [...new URLSearchParams(`&${typeof input === "string" ? input : lossy.decode(input)}`)];
}

const INT_RANGES: Record<IntName, [bigint, bigint]> = {
  u8: [0n, 255n],
  u16: [0n, 65_535n],
  u32: [0n, 4_294_967_295n],
  u64: [0n, 18_446_744_073_709_551_615n],
  usize: [0n, 18_446_744_073_709_551_615n],
  i8: [-128n, 127n],
  i16: [-32_768n, 32_767n],
  i32: [-2_147_483_648n, 2_147_483_647n],
  i64: [-9_223_372_036_854_775_808n, 9_223_372_036_854_775_807n],
  isize: [-9_223_372_036_854_775_808n, 9_223_372_036_854_775_807n],
};

/// `<int>::from_str`: the value, or a refusal that names the type's range.
export function parseRustInt(text: string, name: IntName): bigint | { error: string } {
  const [min, max] = INT_RANGES[name];
  const refused = { error: `${JSON.stringify(text)} is not a whole number from ${min} to ${max}` };
  if (text === "" || text === "+" || text === "-") return refused;
  const negative = text[0] === "-" && min < 0n;
  const digits = text[0] === "+" || negative ? text.slice(1) : text;
  let value = 0n;
  for (const ch of digits) {
    if (ch < "0" || ch > "9") return refused;
    value = value * 10n + (negative ? -1n : 1n) * BigInt(ch.charCodeAt(0) - 0x30);
    if (value > max || value < min) return refused;
  }
  return value;
}

const FLOAT_TEXT = /^[+-]?(?:inf|infinity|nan|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)$/i;

/// `f64::from_str` / `f32::from_str`.
export function parseRustFloat(text: string, name: "f32" | "f64"): number | { error: string } {
  if (!FLOAT_TEXT.test(text)) return { error: `${JSON.stringify(text)} is not a number` };
  const body = text.toLowerCase().replace(/^[+-]/, "");
  const sign = text.startsWith("-") ? -1 : 1;
  const value = body === "inf" || body === "infinity" ? sign * Infinity : body === "nan" ? Number.NaN : Number(text);
  return name === "f32" ? Math.fround(value) : value;
}

/// `bool::from_str`.
export function parseRustBool(text: string): boolean | { error: string } {
  if (text === "true") return true;
  if (text === "false") return false;
  return { error: `${JSON.stringify(text)} is not true or false` };
}
