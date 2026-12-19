//! serde_urlencoded 0.7.1 over form_urlencoded 1.2's pairs, with Rust's `FromStr` texts for scalars.

import type { IntName } from "./schema.ts";
import {
  type Content,
  custom,
  type De,
  type EnumAccess,
  invalidLength,
  type MapAccess,
  type SeqAccess,
  type Visitor,
  visitBool,
  visitEnum,
  visitF64,
  visitI64,
  visitMap,
  visitSeq,
  visitSome,
  visitStr,
  visitU64,
  contentVisitor,
} from "./de.ts";

const lossy = new TextDecoder("utf-8", { ignoreBOM: true });

function hex(b: number): number {
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x41 && b <= 0x46) return b - 0x37;
  if (b >= 0x61 && b <= 0x66) return b - 0x57;
  return -1;
}

/// form_urlencoded's `decode`: `+` is a space, `%XX` a byte (a bad escape stays as it is), then lossy UTF-8.
function decode(bytes: Uint8Array): string {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    if (b === 0x2b) out.push(0x20);
    else if (b === 0x25 && i + 2 < bytes.length + 0 && hex(bytes[i + 1] ?? 0) >= 0 && hex(bytes[i + 2] ?? 0x100) >= 0) {
      out.push(hex(bytes[i + 1] as number) * 16 + hex(bytes[i + 2] as number));
      i += 2;
    } else out.push(b);
  }
  return lossy.decode(Uint8Array.from(out));
}

/// `form_urlencoded::parse`: the name/value pairs, empty pieces skipped.
export function parsePairs(bytes: Uint8Array): [string, string][] {
  const pairs: [string, string][] = [];
  let start = 0;
  for (let i = 0; i <= bytes.length; i++) {
    if (i < bytes.length && bytes[i] !== 0x26) continue;
    const piece = bytes.subarray(start, i);
    start = i + 1;
    if (piece.length === 0) continue;
    const eq = piece.indexOf(0x3d);
    const name = eq < 0 ? piece : piece.subarray(0, eq);
    const value = eq < 0 ? new Uint8Array() : piece.subarray(eq + 1);
    pairs.push([decode(name), decode(value)]);
  }
  return pairs;
}

// Rust's `FromStr` for the primitives.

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

/// `<int>::from_str`: the value, or `ParseIntError`'s text.
export function parseRustInt(text: string, name: IntName): bigint | { error: string } {
  const [min, max] = INT_RANGES[name];
  const signed = min < 0n;
  if (text === "") return { error: "cannot parse integer from empty string" };
  if ((text === "+" || text === "-") && text.length === 1) return { error: "invalid digit found in string" };
  let digits = text;
  let negative = false;
  if (digits[0] === "+") digits = digits.slice(1);
  else if (digits[0] === "-" && signed) {
    negative = true;
    digits = digits.slice(1);
  }
  let value = 0n;
  for (const ch of digits) {
    if (ch < "0" || ch > "9") return { error: "invalid digit found in string" };
    const digit = BigInt(ch.charCodeAt(0) - 0x30);
    value = value * 10n + (negative ? -digit : digit);
    if (value > max) return { error: "number too large to fit in target type" };
    if (value < min) return { error: "number too small to fit in target type" };
  }
  return value;
}

const FLOAT_TEXT = /^[+-]?(?:inf|infinity|nan|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)$/i;

/// `f64::from_str` / `f32::from_str`.
export function parseRustFloat(text: string, name: "f32" | "f64"): number | { error: string } {
  if (text === "") return { error: "cannot parse float from empty string" };
  if (!FLOAT_TEXT.test(text)) return { error: "invalid float literal" };
  const lower = text.toLowerCase();
  const body = lower.replace(/^[+-]/, "");
  const sign = lower.startsWith("-") ? -1 : 1;
  let value: number;
  if (body === "inf" || body === "infinity") value = sign * Infinity;
  else if (body === "nan") value = Number.NaN;
  else value = Number(text);
  return name === "f32" ? Math.fround(value) : value;
}

/// `bool::from_str`.
export function parseRustBool(text: string): boolean | { error: string } {
  if (text === "true") return true;
  if (text === "false") return false;
  return { error: "provided string was not `true` or `false`" };
}

// The deserializers.

/// serde's `StrDeserializer`/`StringDeserializer`: everything is the string.
class StrDe implements De {
  constructor(readonly s: string) {}
  any<T>(v: Visitor<T>): T {
    return visitStr(v, this.s);
  }
  bool<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  int<T>(_n: IntName, v: Visitor<T>): T {
    return this.any(v);
  }
  float<T>(_n: "f32" | "f64", v: Visitor<T>): T {
    return this.any(v);
  }
  char<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  str<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  option<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  unit<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  seq<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  tuple<T>(_l: number, v: Visitor<T>): T {
    return this.any(v);
  }
  map<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  struct<T>(_n: string, _f: readonly string[], v: Visitor<T>): T {
    return this.any(v);
  }
  enum<T>(_n: string, _vs: readonly string[], v: Visitor<T>): T {
    return visitEnum(v, unitOnly(this.s));
  }
  identifier<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  ignored(): void {}
  content(): Content {
    return { t: "str", v: this.s };
  }
}

function unitOnly(s: string): EnumAccess {
  return {
    variant: (seed) => [
      seed(new StrDe(s)),
      {
        unit: () => undefined,
        newtype: () => {
          throw custom("expected unit variant");
        },
        struct: () => {
          throw custom("expected unit variant");
        },
      },
    ],
  };
}

/// serde_urlencoded's `Part`: one decoded name or value.
class PartDe extends StrDe {
  override option<T>(v: Visitor<T>): T {
    return visitSome(v, this);
  }
  override bool<T>(v: Visitor<T>): T {
    const parsed = parseRustBool(this.s);
    if (typeof parsed === "object") throw custom(parsed.error);
    return visitBool(v, parsed);
  }
  override int<T>(name: IntName, v: Visitor<T>): T {
    const parsed = parseRustInt(this.s, name);
    if (typeof parsed === "object") throw custom(parsed.error);
    const n = parsed >= -9_007_199_254_740_991n && parsed <= 9_007_199_254_740_991n ? Number(parsed) : parsed;
    return parsed < 0n ? visitI64(v, n) : visitU64(v, n);
  }
  override float<T>(name: "f32" | "f64", v: Visitor<T>): T {
    const parsed = parseRustFloat(this.s, name);
    if (typeof parsed === "object") throw custom(parsed.error);
    return visitF64(v, parsed);
  }
  override enum<T>(_n: string, _vs: readonly string[], v: Visitor<T>): T {
    return visitEnum(v, unitOnly(this.s));
  }
}

/// serde's `PairDeserializer` (a pair as a 2-tuple).
class PairDe extends StrDe {
  constructor(
    readonly k: string,
    readonly v: string,
  ) {
    super(k);
  }
  override any<T>(vis: Visitor<T>): T {
    return this.seq(vis);
  }
  override seq<T>(vis: Visitor<T>): T {
    const items = [this.k, this.v];
    let taken = 0;
    const access: SeqAccess = {
      next: (seed) => {
        const item = items[taken];
        if (item === undefined) return undefined;
        taken += 1;
        return { value: seed(new PartDe(item)) };
      },
    };
    const pair = visitSeq(vis, access);
    if (taken === 2) return pair;
    throw invalidLength(2, `${taken} element${taken === 1 ? "" : "s"} in sequence`);
  }
  override tuple<T>(len: number, vis: Visitor<T>): T {
    if (len === 2) return this.seq(vis);
    throw invalidLength(2, `${len} element${len === 1 ? "" : "s"} in sequence`);
  }
  override bool<T>(vis: Visitor<T>): T {
    return this.any(vis);
  }
  override str<T>(vis: Visitor<T>): T {
    return this.any(vis);
  }
  override option<T>(vis: Visitor<T>): T {
    return this.any(vis);
  }
  override map<T>(vis: Visitor<T>): T {
    return this.any(vis);
  }
  override struct<T>(_n: string, _f: readonly string[], vis: Visitor<T>): T {
    return this.any(vis);
  }
  override identifier<T>(vis: Visitor<T>): T {
    return this.any(vis);
  }
  override content(): Content {
    return this.any(contentVisitor);
  }
}

/// `serde_urlencoded::Deserializer`: a `MapDeserializer` over the pairs.
export class UrlDe implements De {
  index = 0;
  pending: string | undefined;
  constructor(readonly pairs: [string, string][]) {}

  private access(): MapAccess & SeqAccess {
    return {
      nextKey: (seed) => {
        const pair = this.pairs[this.index];
        if (pair === undefined) return undefined;
        this.index += 1;
        this.pending = pair[1];
        return { value: seed(new PartDe(pair[0])) };
      },
      nextValue: (seed) => {
        const value = this.pending;
        this.pending = undefined;
        if (value === undefined) throw new Error("MapAccess::next_value called before next_key");
        return seed(new PartDe(value));
      },
      next: (seed) => {
        const pair = this.pairs[this.index];
        if (pair === undefined) return undefined;
        this.index += 1;
        return { value: seed(new PairDe(pair[0], pair[1])) };
      },
    };
  }
  any<T>(v: Visitor<T>): T {
    return this.map(v);
  }
  map<T>(v: Visitor<T>): T {
    return visitMap(v, this.access());
  }
  seq<T>(v: Visitor<T>): T {
    return visitSeq(v, this.access());
  }
  unit<T>(v: Visitor<T>): T {
    const remaining = this.pairs.length - this.index;
    if (remaining > 0) {
      throw invalidLength(this.index + remaining, `${this.index} element${this.index === 1 ? "" : "s"} in map`);
    }
    return v.unit ? v.unit() : this.map(v);
  }
  bool<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  int<T>(_n: IntName, v: Visitor<T>): T {
    return this.any(v);
  }
  float<T>(_n: "f32" | "f64", v: Visitor<T>): T {
    return this.any(v);
  }
  char<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  str<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  option<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  tuple<T>(_l: number, v: Visitor<T>): T {
    return this.any(v);
  }
  struct<T>(_n: string, _f: readonly string[], v: Visitor<T>): T {
    return this.any(v);
  }
  enum<T>(_n: string, _vs: readonly string[], v: Visitor<T>): T {
    return this.any(v);
  }
  identifier<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  ignored(): void {
    this.any({ expecting: "", map: () => null });
  }
  content(): Content {
    return this.any(contentVisitor);
  }
}
