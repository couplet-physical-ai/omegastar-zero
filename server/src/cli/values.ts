// The value parsers of the command line, with the rules Rust's `FromStr` and clap's parsers apply:
// paths, ranged integers, yes/no words and IP addresses. Each one returns the value or throws
// commander's `InvalidArgumentError`, which commander reports with the option and the value.

import { InvalidArgumentError } from "commander";

/** A value parser: the parsed value, or a thrown `InvalidArgumentError`. */
export type ValueParser = (raw: string) => unknown;

/** `PathBuf`: any text but the empty string. */
export const PATH: ValueParser = (raw) => {
  if (raw === "") throw new InvalidArgumentError("a value is required");
  return raw;
};

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;
const U64_MAX = 2n ** 64n - 1n;

/**
 * Parses a 64-bit integer using Rust's `str::parse::<i64>()` or `::<u64>()` rules.
 * It allows an optional `+`, or `-` for signed values, followed by ASCII digits.
 * The value must fit the type's range.
 * Errors use commander's style: `argument 'x' is invalid. Not a whole number.`
 */
export function parseRustInt(text: string, signed: boolean): bigint {
  const sign = text[0] === "+" || (signed && text[0] === "-") ? text[0] : "";
  const digits = text.slice(sign.length);
  if (!/^[0-9]+$/.test(digits)) throw new InvalidArgumentError("Not a whole number.");
  const value = sign === "-" ? -BigInt(digits) : BigInt(digits);
  const max = signed ? I64_MAX : U64_MAX;
  const min = signed ? I64_MIN : 0n;
  if (value > max) throw new InvalidArgumentError(`Too large (max ${max}).`);
  if (value < min) throw new InvalidArgumentError(`Too small (min ${min}).`);
  return value;
}

/** An integer in `min..=max` (clap's `RangedI64ValueParser`, which `u16` and `u32` use). */
export function rangedI64(min: bigint, max: bigint): ValueParser {
  return (raw) => {
    const value = parseRustInt(raw, true);
    if (value < min || value > max) throw new InvalidArgumentError(`Must be from ${min} to ${max}.`);
    return Number(value);
  };
}

export const U16 = rangedI64(0n, 65535n);
export const U32 = rangedI64(0n, 4294967295n);

/** `u64`: the whole unsigned range. */
export const U64: ValueParser = (raw) => Number(parseRustInt(raw, false));

const TRUE_WORDS = ["y", "yes", "t", "true", "on", "1"];
const FALSE_WORDS = ["n", "no", "f", "false", "off", "0"];

/** Yes/no words, case-insensitive (clap's `BoolishValueParser`). */
export const BOOLISH: ValueParser = (raw) => {
  const word = raw.toLowerCase();
  if (TRUE_WORDS.includes(word)) return true;
  if (FALSE_WORDS.includes(word)) return false;
  throw new InvalidArgumentError("value was not a boolean: on or off");
};

/** Rust `IpAddr::from_str`: an IPv4 or IPv6 address without a zone; the text as given. */
export const IP_ADDR: ValueParser = (raw) => {
  // node:net loads only when an address is given, not on every start.
  const { isIP } = process.getBuiltinModule("node:net");
  if (isIP(raw) === 0 || raw.includes("%")) throw new InvalidArgumentError("invalid IP address syntax");
  return raw;
};
