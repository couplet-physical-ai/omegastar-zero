//! serde's data model in TypeScript: `Deserializer`, `Visitor` and the access traits, the derive's visitors for
//! each Rust shape, serde_path_to_error's tracking wrapper, serde's `Content` buffering, and serde_json's
//! `Deserializer` on top of json.ts's reader.

import { compareUtf8, JsonCode, JsonError, type JsonReader, type ParserNumber, formatF64, sortedObject, valueOfFloat } from "../json.ts";
import { CustomOut, type Field, type IntName, type SerdeType, type Variant } from "./schema.ts";

// ---------------------------------------------------------------------------------------------------------------
// Errors (serde_json's `Error`: a code, a position, a category; data errors start without a position).

/// `de::Error::custom`.
export function custom(message: string): JsonError {
  return new JsonError(message, 0, 0, "data");
}

/// `de::Error::invalid_type`.
export function invalidType(unexpected: string, expected: string): JsonError {
  return custom(`invalid type: ${unexpected}, expected ${expected}`);
}

/// `de::Error::invalid_value`.
export function invalidValue(unexpected: string, expected: string): JsonError {
  return custom(`invalid value: ${unexpected}, expected ${expected}`);
}

/// `de::Error::invalid_length`.
export function invalidLength(len: number, expected: string): JsonError {
  return custom(`invalid length ${len}, expected ${expected}`);
}

/// serde's `OneOf`.
function oneOf(names: readonly string[]): string {
  if (names.length === 1) return `\`${names[0]}\``;
  if (names.length === 2) return `\`${names[0]}\` or \`${names[1]}\``;
  return `one of ${names.map((n) => `\`${n}\``).join(", ")}`;
}

/// `de::Error::unknown_field`.
export function unknownField(field: string, expected: readonly string[]): JsonError {
  return custom(
    expected.length === 0
      ? `unknown field \`${field}\`, there are no fields`
      : `unknown field \`${field}\`, expected ${oneOf(expected)}`,
  );
}

/// `de::Error::unknown_variant`.
export function unknownVariant(variant: string, expected: readonly string[]): JsonError {
  return custom(
    expected.length === 0
      ? `unknown variant \`${variant}\`, there are no variants`
      : `unknown variant \`${variant}\`, expected ${oneOf(expected)}`,
  );
}

/// Characters Rust's `str` `Debug` writes as `\u{…}` (not printable, or grapheme extenders).
const NOT_PRINTABLE = /^[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}\p{Grapheme_Extend}]$/u;

/// Rust's `{:?}` of a `str`.
export function rustDebugStr(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\0") out += "\\0";
    else if (code >= 0x20 && code < 0x7f) out += ch;
    else if (NOT_PRINTABLE.test(ch)) out += `\\u{${code.toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
}

/// `Unexpected` texts (serde_json's: null for unit, zmij floats).
export const Unexpected = {
  bool: (v: boolean) => `boolean \`${v}\``,
  int: (v: number | bigint) => `integer \`${v}\``,
  float: (v: number) => `floating point \`${formatF64(v)}\``,
  str: (v: string) => `string ${rustDebugStr(v)}`,
  unit: "null",
  option: "Option value",
  seq: "sequence",
  map: "map",
  enum: "enum",
  unitVariant: "unit variant",
};

// ---------------------------------------------------------------------------------------------------------------
// The data model.

/// A `DeserializeSeed`: reads one value from a deserializer.
export type Seed<T> = (d: De) => T;

/// serde's `Visitor`: missing methods answer `invalid type` with [`expecting`].
export interface Visitor<T> {
  expecting: string;
  bool?(v: boolean): T;
  u64?(v: number | bigint): T;
  i64?(v: number | bigint): T;
  f64?(v: number): T;
  str?(v: string): T;
  unit?(): T;
  none?(): T;
  some?(d: De): T;
  seq?(a: SeqAccess): T;
  map?(a: MapAccess): T;
  enum?(a: EnumAccess): T;
}

export interface SeqAccess {
  next<T>(seed: Seed<T>): { value: T } | undefined;
}

export interface MapAccess {
  nextKey<T>(seed: Seed<T>): { value: T } | undefined;
  nextValue<T>(seed: Seed<T>): T;
}

export interface EnumAccess {
  variant<T>(seed: Seed<T>): [T, VariantAccess];
}

export interface VariantAccess {
  unit(): void;
  newtype<T>(seed: Seed<T>): T;
  struct<T>(fields: readonly string[], v: Visitor<T>): T;
}

/// serde's `Deserializer`.
export interface De {
  any<T>(v: Visitor<T>): T;
  bool<T>(v: Visitor<T>): T;
  int<T>(name: IntName, v: Visitor<T>): T;
  float<T>(name: "f32" | "f64", v: Visitor<T>): T;
  char<T>(v: Visitor<T>): T;
  str<T>(v: Visitor<T>): T;
  option<T>(v: Visitor<T>): T;
  unit<T>(v: Visitor<T>): T;
  seq<T>(v: Visitor<T>): T;
  tuple<T>(len: number, v: Visitor<T>): T;
  map<T>(v: Visitor<T>): T;
  struct<T>(name: string, fields: readonly string[], v: Visitor<T>): T;
  enum<T>(name: string, variants: readonly string[], v: Visitor<T>): T;
  identifier<T>(v: Visitor<T>): T;
  ignored(): void;
  /// `__deserialize_content_v1` (defaults to `any`).
  content(): Content;
}

// Default visitor methods.
export function visitBool<T>(v: Visitor<T>, b: boolean): T {
  if (v.bool) return v.bool(b);
  throw invalidType(Unexpected.bool(b), v.expecting);
}
export function visitU64<T>(v: Visitor<T>, n: number | bigint): T {
  if (v.u64) return v.u64(n);
  throw invalidType(Unexpected.int(n), v.expecting);
}
export function visitI64<T>(v: Visitor<T>, n: number | bigint): T {
  if (v.i64) return v.i64(n);
  throw invalidType(Unexpected.int(n), v.expecting);
}
export function visitF64<T>(v: Visitor<T>, n: number): T {
  if (v.f64) return v.f64(n);
  throw invalidType(Unexpected.float(n), v.expecting);
}
export function visitStr<T>(v: Visitor<T>, s: string): T {
  if (v.str) return v.str(s);
  throw invalidType(Unexpected.str(s), v.expecting);
}
export function visitUnit<T>(v: Visitor<T>): T {
  if (v.unit) return v.unit();
  throw invalidType(Unexpected.unit, v.expecting);
}
export function visitNone<T>(v: Visitor<T>): T {
  if (v.none) return v.none();
  throw invalidType(Unexpected.option, v.expecting);
}
export function visitSome<T>(v: Visitor<T>, d: De): T {
  if (v.some) return v.some(d);
  throw invalidType(Unexpected.option, v.expecting);
}
export function visitSeq<T>(v: Visitor<T>, a: SeqAccess): T {
  if (v.seq) return v.seq(a);
  throw invalidType(Unexpected.seq, v.expecting);
}
export function visitMap<T>(v: Visitor<T>, a: MapAccess): T {
  if (v.map) return v.map(a);
  throw invalidType(Unexpected.map, v.expecting);
}
export function visitEnum<T>(v: Visitor<T>, a: EnumAccess): T {
  if (v.enum) return v.enum(a);
  throw invalidType(Unexpected.enum, v.expecting);
}

function visitNumber<T>(v: Visitor<T>, n: ParserNumber): T {
  if (n.kind === "f64") return visitF64(v, n.value);
  if (n.kind === "u64") return visitU64(v, n.value);
  return visitI64(v, n.value);
}

// ---------------------------------------------------------------------------------------------------------------
// serde's `Content` (what untagged, internally tagged and flattened shapes buffer).

export type Content =
  | { t: "bool"; v: boolean }
  | { t: "u64"; v: number | bigint }
  | { t: "i64"; v: number | bigint }
  | { t: "f64"; v: number }
  | { t: "str"; v: string }
  | { t: "unit" }
  | { t: "none" }
  | { t: "some"; v: Content }
  | { t: "seq"; v: Content[] }
  | { t: "map"; v: [Content, Content][] };

function unexpectedOf(c: Content): string {
  switch (c.t) {
    case "bool":
      return Unexpected.bool(c.v);
    case "u64":
    case "i64":
      return Unexpected.int(c.v);
    case "f64":
      return Unexpected.float(c.v);
    case "str":
      return Unexpected.str(c.v);
    case "unit":
      return Unexpected.unit;
    case "none":
    case "some":
      return Unexpected.option;
    case "seq":
      return Unexpected.seq;
    case "map":
      return Unexpected.map;
  }
}

/// serde's `ContentVisitor`.
export const contentVisitor: Visitor<Content> = {
  expecting: "any value",
  bool: (v) => ({ t: "bool", v }),
  u64: (v) => ({ t: "u64", v }),
  i64: (v) => ({ t: "i64", v }),
  f64: (v) => ({ t: "f64", v }),
  str: (v) => ({ t: "str", v }),
  unit: () => ({ t: "unit" }),
  none: () => ({ t: "none" }),
  some: (d) => ({ t: "some", v: d.content() }),
  seq: (a) => {
    const items: Content[] = [];
    for (let e = a.next((d) => d.content()); e !== undefined; e = a.next((d) => d.content())) items.push(e.value);
    return { t: "seq", v: items };
  },
  map: (a) => {
    const entries: [Content, Content][] = [];
    for (let k = a.nextKey((d) => d.content()); k !== undefined; k = a.nextKey((d) => d.content())) {
      entries.push([k.value, a.nextValue((d) => d.content())]);
    }
    return { t: "map", v: entries };
  },
};

function expectedIn(count: number, what: "sequence" | "map"): string {
  return count === 1 ? `1 element in ${what}` : `${count} elements in ${what}`;
}

function visitContentSeq<T>(items: Content[], v: Visitor<T>): T {
  let index = 0;
  const access: SeqAccess = {
    next: (seed) => {
      const item = items[index];
      if (item === undefined) return undefined;
      index += 1;
      return { value: seed(new ContentDe(item)) };
    },
  };
  const value = visitSeq(v, access);
  if (index < items.length) throw invalidLength(items.length, expectedIn(index, "sequence"));
  return value;
}

function visitContentMap<T>(entries: [Content, Content][], v: Visitor<T>): T {
  let index = 0;
  let pending: Content | undefined;
  const access: MapAccess = {
    nextKey: (seed) => {
      const entry = entries[index];
      if (entry === undefined) return undefined;
      index += 1;
      pending = entry[1];
      return { value: seed(new ContentDe(entry[0])) };
    },
    nextValue: (seed) => {
      const value = pending;
      pending = undefined;
      if (value === undefined) throw custom("value is missing");
      return seed(new ContentDe(value));
    },
  };
  const value = visitMap(v, access);
  if (index < entries.length) throw invalidLength(entries.length, expectedIn(index, "map"));
  return value;
}

/// serde's `ContentDeserializer` (and `ContentRefDeserializer`, which behaves the same here).
export class ContentDe implements De {
  constructor(readonly c: Content) {}

  private invalid(expecting: string): JsonError {
    return invalidType(unexpectedOf(this.c), expecting);
  }

  any<T>(v: Visitor<T>): T {
    const c = this.c;
    switch (c.t) {
      case "bool":
        return visitBool(v, c.v);
      case "u64":
        return visitU64(v, c.v);
      case "i64":
        return visitI64(v, c.v);
      case "f64":
        return visitF64(v, c.v);
      case "str":
        return visitStr(v, c.v);
      case "unit":
        return visitUnit(v);
      case "none":
        return visitNone(v);
      case "some":
        return visitSome(v, new ContentDe(c.v));
      case "seq":
        return visitContentSeq(c.v, v);
      case "map":
        return visitContentMap(c.v, v);
    }
  }
  bool<T>(v: Visitor<T>): T {
    if (this.c.t === "bool") return visitBool(v, this.c.v);
    throw this.invalid(v.expecting);
  }
  int<T>(_name: IntName, v: Visitor<T>): T {
    if (this.c.t === "u64") return visitU64(v, this.c.v);
    if (this.c.t === "i64") return visitI64(v, this.c.v);
    throw this.invalid(v.expecting);
  }
  float<T>(_name: "f32" | "f64", v: Visitor<T>): T {
    if (this.c.t === "f64") return visitF64(v, this.c.v);
    if (this.c.t === "u64") return visitU64(v, this.c.v);
    if (this.c.t === "i64") return visitI64(v, this.c.v);
    throw this.invalid(v.expecting);
  }
  char<T>(v: Visitor<T>): T {
    return this.str(v);
  }
  str<T>(v: Visitor<T>): T {
    if (this.c.t === "str") return visitStr(v, this.c.v);
    throw this.invalid(v.expecting);
  }
  option<T>(v: Visitor<T>): T {
    if (this.c.t === "none") return visitNone(v);
    if (this.c.t === "some") return visitSome(v, new ContentDe(this.c.v));
    if (this.c.t === "unit") return visitUnit(v);
    return visitSome(v, this);
  }
  unit<T>(v: Visitor<T>): T {
    if (this.c.t === "unit" || (this.c.t === "map" && this.c.v.length === 0)) return visitUnit(v);
    throw this.invalid(v.expecting);
  }
  seq<T>(v: Visitor<T>): T {
    if (this.c.t === "seq") return visitContentSeq(this.c.v, v);
    throw this.invalid(v.expecting);
  }
  tuple<T>(_len: number, v: Visitor<T>): T {
    return this.seq(v);
  }
  map<T>(v: Visitor<T>): T {
    if (this.c.t === "map") return visitContentMap(this.c.v, v);
    throw this.invalid(v.expecting);
  }
  struct<T>(_name: string, _fields: readonly string[], v: Visitor<T>): T {
    if (this.c.t === "seq") return visitContentSeq(this.c.v, v);
    if (this.c.t === "map") return visitContentMap(this.c.v, v);
    throw this.invalid(v.expecting);
  }
  enum<T>(_name: string, _variants: readonly string[], v: Visitor<T>): T {
    const c = this.c;
    let variant: Content;
    let value: Content | undefined;
    if (c.t === "map") {
      const [first, second] = c.v;
      if (first === undefined || second !== undefined) throw invalidValue(Unexpected.map, "map with a single key");
      [variant, value] = first;
    } else if (c.t === "str") {
      variant = c;
    } else {
      throw invalidType(unexpectedOf(c), "string or map");
    }
    const access: EnumAccess = {
      variant: (seed) => [seed(new ContentDe(variant)), new ContentVariant(value)],
    };
    return visitEnum(v, access);
  }
  identifier<T>(v: Visitor<T>): T {
    if (this.c.t === "str") return visitStr(v, this.c.v);
    if (this.c.t === "u64") return visitU64(v, this.c.v);
    throw this.invalid(v.expecting);
  }
  ignored(): void {}
  content(): Content {
    return this.c;
  }
}

class ContentVariant implements VariantAccess {
  constructor(readonly value: Content | undefined) {}
  unit(): void {
    if (this.value !== undefined) new ContentDe(this.value).unit(unitVisitor);
  }
  newtype<T>(seed: Seed<T>): T {
    if (this.value === undefined) throw invalidType(Unexpected.unitVariant, "newtype variant");
    return seed(new ContentDe(this.value));
  }
  struct<T>(_fields: readonly string[], v: Visitor<T>): T {
    const c = this.value;
    if (c === undefined) throw invalidType(Unexpected.unitVariant, "struct variant");
    if (c.t === "map") return visitContentMap(c.v, v);
    if (c.t === "seq") return visitContentSeq(c.v, v);
    throw invalidType(unexpectedOf(c), "struct variant");
  }
}

const unitVisitor: Visitor<null> = { expecting: "unit", unit: () => null };

/// serde's `FlatMapDeserializer` over the entries a struct with `#[serde(flatten)]` did not know.
class FlatMapDe implements De {
  constructor(readonly entries: ([Content, Content] | undefined)[]) {}

  private other(): never {
    throw custom("can only flatten structs and maps");
  }
  any<T>(v: Visitor<T>): T {
    return this.map(v);
  }
  map<T>(v: Visitor<T>): T {
    let index = 0;
    let pending: Content | undefined;
    return visitMap(v, {
      nextKey: (seed) => {
        while (index < this.entries.length) {
          const entry = this.entries[index];
          index += 1;
          if (entry !== undefined) {
            pending = entry[1];
            return { value: seed(new ContentDe(entry[0])) };
          }
        }
        return undefined;
      },
      nextValue: (seed) => {
        const value = pending;
        pending = undefined;
        if (value === undefined) throw custom("value is missing");
        return seed(new ContentDe(value));
      },
    });
  }
  struct<T>(_name: string, fields: readonly string[], v: Visitor<T>): T {
    let index = 0;
    let pending: Content | undefined;
    return visitMap(v, {
      nextKey: (seed) => {
        while (index < this.entries.length) {
          const entry = this.entries[index];
          const i = index;
          index += 1;
          if (entry !== undefined && entry[0].t === "str" && fields.includes(entry[0].v)) {
            this.entries[i] = undefined;
            pending = entry[1];
            return { value: seed(new ContentDe(entry[0])) };
          }
        }
        return undefined;
      },
      nextValue: (seed) => {
        const value = pending;
        pending = undefined;
        if (value === undefined) throw custom("value is missing");
        return seed(new ContentDe(value));
      },
    });
  }
  option<T>(v: Visitor<T>): T {
    try {
      return visitSome(v, this);
    } catch {
      return visitNone(v);
    }
  }
  unit<T>(v: Visitor<T>): T {
    return visitUnit(v);
  }
  ignored(): void {}
  bool<T>(): T {
    return this.other();
  }
  int<T>(): T {
    return this.other();
  }
  float<T>(): T {
    return this.other();
  }
  char<T>(): T {
    return this.other();
  }
  str<T>(): T {
    return this.other();
  }
  seq<T>(): T {
    return this.other();
  }
  tuple<T>(): T {
    return this.other();
  }
  enum<T>(name: string): T {
    throw custom(`no variant of enum ${name} found in flattened data`);
  }
  identifier<T>(): T {
    return this.other();
  }
  /// `Content::deserialize` goes through `deserialize_any`: the entries left, as a map (a flattened untagged enum).
  content(): Content {
    return this.map(contentVisitor);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// serde_path_to_error.

/// One step of the path.
export type Segment = { seq: number } | { key: string } | { unknown: true };

type Chain = { parent: Chain; seg: Segment } | null;

/// Where the first (deepest) error happened.
export class Track {
  path: Segment[] | undefined;

  trigger(chain: Chain): void {
    if (this.path !== undefined) return;
    const segs: Segment[] = [];
    for (let c = chain; c !== null; c = c.parent) segs.push(c.seg);
    this.path = segs.toReversed();
  }
}

/// serde_path_to_error's `Path` display (`a.b[0].c`), or `undefined` when the path is empty or only `?`.
export function pathText(path: readonly Segment[] | undefined): string | undefined {
  if (path === undefined || path.every((s) => "unknown" in s)) return undefined;
  let out = "";
  let separator = "";
  for (const s of path) {
    if ("seq" in s) out += `[${s.seq}]`;
    else out += `${separator}${"key" in s ? s.key : "?"}`;
    separator = ".";
  }
  return out;
}

function guard<T>(track: Track, chain: Chain, run: () => T): T {
  try {
    return run();
  } catch (e) {
    track.trigger(chain);
    throw e;
  }
}

function wrapVisitor<T>(v: Visitor<T>, chain: Chain, track: Track): Visitor<T> {
  const w: Visitor<T> = { expecting: v.expecting };
  if (v.bool) w.bool = (x) => guard(track, chain, () => (v.bool as (x: boolean) => T)(x));
  if (v.u64) w.u64 = (x) => guard(track, chain, () => (v.u64 as (x: number | bigint) => T)(x));
  if (v.i64) w.i64 = (x) => guard(track, chain, () => (v.i64 as (x: number | bigint) => T)(x));
  if (v.f64) w.f64 = (x) => guard(track, chain, () => (v.f64 as (x: number) => T)(x));
  if (v.str) w.str = (x) => guard(track, chain, () => (v.str as (x: string) => T)(x));
  if (v.unit) w.unit = () => guard(track, chain, () => (v.unit as () => T)());
  if (v.none) w.none = () => guard(track, chain, () => (v.none as () => T)());
  if (v.some) w.some = (d) => guard(track, chain, () => (v.some as (d: De) => T)(new TrackedDe(d, chain, track)));
  if (v.seq) w.seq = (a) => guard(track, chain, () => (v.seq as (a: SeqAccess) => T)(new TrackedSeq(a, chain, track)));
  if (v.map) w.map = (a) => guard(track, chain, () => (v.map as (a: MapAccess) => T)(new TrackedMap(a, chain, track)));
  if (v.enum) {
    w.enum = (a) => guard(track, chain, () => (v.enum as (a: EnumAccess) => T)(new TrackedEnum(a, chain, track)));
  }
  return w;
}

class TrackedSeq implements SeqAccess {
  index = 0;
  constructor(
    readonly inner: SeqAccess,
    readonly chain: Chain,
    readonly track: Track,
  ) {}
  next<T>(seed: Seed<T>): { value: T } | undefined {
    const child: Chain = { parent: this.chain, seg: { seq: this.index } };
    this.index += 1;
    return guard(this.track, this.chain, () =>
      this.inner.next((d) => guard(this.track, child, () => seed(new TrackedDe(d, child, this.track)))),
    );
  }
}

class TrackedMap implements MapAccess {
  key: string | undefined;
  constructor(
    readonly inner: MapAccess,
    readonly chain: Chain,
    readonly track: Track,
  ) {}
  nextKey<T>(seed: Seed<T>): { value: T } | undefined {
    this.key = undefined;
    try {
      return this.inner.nextKey((d) => seed(new CaptureKeyDe(d, (k) => (this.key = k))));
    } catch (e) {
      const key = this.key;
      this.key = undefined;
      this.track.trigger({ parent: this.chain, seg: key === undefined ? { unknown: true } : { key } });
      throw e;
    }
  }
  nextValue<T>(seed: Seed<T>): T {
    const key = this.key;
    this.key = undefined;
    const child: Chain = { parent: this.chain, seg: key === undefined ? { unknown: true } : { key } };
    return guard(this.track, this.chain, () =>
      this.inner.nextValue((d) => guard(this.track, child, () => seed(new TrackedDe(d, child, this.track)))),
    );
  }
}

class TrackedEnum implements EnumAccess {
  constructor(
    readonly inner: EnumAccess,
    readonly chain: Chain,
    readonly track: Track,
  ) {}
  variant<T>(seed: Seed<T>): [T, VariantAccess] {
    let captured: string | undefined;
    const [value, access] = guard(this.track, this.chain, () =>
      this.inner.variant((d) => seed(new CaptureKeyDe(d, (k) => (captured = k)))),
    );
    const child: Chain = { parent: this.chain, seg: captured === undefined ? { unknown: true } : { key: captured } };
    return [value, new TrackedVariant(access, child, this.track)];
  }
}

class TrackedVariant implements VariantAccess {
  constructor(
    readonly inner: VariantAccess,
    readonly chain: Chain,
    readonly track: Track,
  ) {}
  unit(): void {
    guard(this.track, this.chain, () => this.inner.unit());
  }
  newtype<T>(seed: Seed<T>): T {
    return guard(this.track, this.chain, () =>
      this.inner.newtype((d) => guard(this.track, this.chain, () => seed(new TrackedDe(d, this.chain, this.track)))),
    );
  }
  struct<T>(fields: readonly string[], v: Visitor<T>): T {
    return guard(this.track, this.chain, () => this.inner.struct(fields, wrapVisitor(v, this.chain, this.track)));
  }
}

/// serde_path_to_error's `Deserializer` wrapper.
export class TrackedDe implements De {
  constructor(
    readonly inner: De,
    readonly chain: Chain,
    readonly track: Track,
  ) {}
  private w<T>(v: Visitor<T>): Visitor<T> {
    return wrapVisitor(v, this.chain, this.track);
  }
  private g<T>(run: () => T): T {
    return guard(this.track, this.chain, run);
  }
  any<T>(v: Visitor<T>): T {
    return this.g(() => this.inner.any(this.w(v)));
  }
  bool<T>(v: Visitor<T>): T {
    return this.g(() => this.inner.bool(this.w(v)));
  }
  int<T>(name: IntName, v: Visitor<T>): T {
    return this.g(() => this.inner.int(name, this.w(v)));
  }
  float<T>(name: "f32" | "f64", v: Visitor<T>): T {
    return this.g(() => this.inner.float(name, this.w(v)));
  }
  char<T>(v: Visitor<T>): T {
    return this.g(() => this.inner.char(this.w(v)));
  }
  str<T>(v: Visitor<T>): T {
    return this.g(() => this.inner.str(this.w(v)));
  }
  option<T>(v: Visitor<T>): T {
    return this.g(() => this.inner.option(this.w(v)));
  }
  unit<T>(v: Visitor<T>): T {
    return this.g(() => this.inner.unit(this.w(v)));
  }
  seq<T>(v: Visitor<T>): T {
    return this.g(() => this.inner.seq(this.w(v)));
  }
  tuple<T>(len: number, v: Visitor<T>): T {
    return this.g(() => this.inner.tuple(len, this.w(v)));
  }
  map<T>(v: Visitor<T>): T {
    return this.g(() => this.inner.map(this.w(v)));
  }
  struct<T>(name: string, fields: readonly string[], v: Visitor<T>): T {
    return this.g(() => this.inner.struct(name, fields, this.w(v)));
  }
  enum<T>(name: string, variants: readonly string[], v: Visitor<T>): T {
    return this.g(() => this.inner.enum(name, variants, this.w(v)));
  }
  identifier<T>(v: Visitor<T>): T {
    return this.g(() => this.inner.identifier(this.w(v)));
  }
  ignored(): void {
    this.g(() => this.inner.ignored());
  }
  content(): Content {
    return this.any(contentVisitor);
  }
}

/// serde_path_to_error's `CaptureKey`: remembers a key's text as it is visited.
class CaptureKeyDe implements De {
  constructor(
    readonly inner: De,
    readonly capture: (key: string) => void,
  ) {}
  private w<T>(v: Visitor<T>): Visitor<T> {
    const w: Visitor<T> = { ...v };
    if (v.str) {
      const f = v.str.bind(v);
      w.str = (s) => {
        this.capture(s);
        return f(s);
      };
    } else {
      w.str = (s) => {
        this.capture(s);
        return visitStr(v, s);
      };
    }
    w.bool = (b) => {
      this.capture(String(b));
      return visitBool(v, b);
    };
    w.u64 = (n) => {
      this.capture(String(n));
      return visitU64(v, n);
    };
    w.i64 = (n) => {
      this.capture(String(n));
      return visitI64(v, n);
    };
    return w;
  }
  any<T>(v: Visitor<T>): T {
    return this.inner.any(this.w(v));
  }
  bool<T>(v: Visitor<T>): T {
    return this.inner.bool(this.w(v));
  }
  int<T>(name: IntName, v: Visitor<T>): T {
    return this.inner.int(name, this.w(v));
  }
  float<T>(name: "f32" | "f64", v: Visitor<T>): T {
    return this.inner.float(name, this.w(v));
  }
  char<T>(v: Visitor<T>): T {
    return this.inner.char(this.w(v));
  }
  str<T>(v: Visitor<T>): T {
    return this.inner.str(this.w(v));
  }
  option<T>(v: Visitor<T>): T {
    return this.inner.option(this.w(v));
  }
  unit<T>(v: Visitor<T>): T {
    return this.inner.unit(this.w(v));
  }
  seq<T>(v: Visitor<T>): T {
    return this.inner.seq(this.w(v));
  }
  tuple<T>(len: number, v: Visitor<T>): T {
    return this.inner.tuple(len, this.w(v));
  }
  map<T>(v: Visitor<T>): T {
    return this.inner.map(this.w(v));
  }
  struct<T>(name: string, fields: readonly string[], v: Visitor<T>): T {
    return this.inner.struct(name, fields, this.w(v));
  }
  enum<T>(name: string, variants: readonly string[], v: Visitor<T>): T {
    return this.inner.enum(name, variants, this.w(v));
  }
  identifier<T>(v: Visitor<T>): T {
    return this.inner.identifier(this.w(v));
  }
  ignored(): void {
    this.inner.ignored();
  }
  content(): Content {
    return this.any(contentVisitor);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// serde_json's `Deserializer`.

/// `&mut serde_json::Deserializer<SliceRead>`.
export class JsonDe implements De {
  constructor(readonly r: JsonReader) {}

  private fixed<T>(run: () => T): T {
    try {
      return run();
    } catch (e) {
      throw this.r.fixPosition(e);
    }
  }

  /// `peek_invalid_type`.
  private peekInvalidType(expecting: string): unknown {
    const r = this.r;
    let unexpected: string;
    switch (r.peekOrNull()) {
      case 0x6e:
        r.eat();
        r.parseIdent("ull");
        unexpected = Unexpected.unit;
        break;
      case 0x74:
        r.eat();
        r.parseIdent("rue");
        unexpected = Unexpected.bool(true);
        break;
      case 0x66:
        r.eat();
        r.parseIdent("alse");
        unexpected = Unexpected.bool(false);
        break;
      case 0x2d: {
        r.eat();
        const n = r.parseInteger(false);
        unexpected = n.kind === "f64" ? Unexpected.float(n.value) : Unexpected.int(n.value);
        break;
      }
      case 0x22:
        r.eat();
        unexpected = Unexpected.str(r.parseStr());
        break;
      case 0x5b:
        unexpected = Unexpected.seq;
        break;
      case 0x7b:
        unexpected = Unexpected.map;
        break;
      default: {
        const p = r.peekOrNull();
        if (p >= 0x30 && p <= 0x39) {
          const n = r.parseInteger(true);
          unexpected = n.kind === "f64" ? Unexpected.float(n.value) : Unexpected.int(n.value);
          break;
        }
        return r.peekError(JsonCode.expectedValue);
      }
    }
    return r.fixPosition(invalidType(unexpected, expecting));
  }

  private peekOrEof(): number {
    const b = this.r.ws();
    if (b === undefined) throw this.r.peekError(JsonCode.eofValue);
    return b;
  }

  /// `[` with `check_recursion`, the visitor, then `end_seq` (which runs even when the visitor failed).
  private inSeq<T>(v: Visitor<T>): T {
    const r = this.r;
    r.enter();
    r.eat();
    let value: T | undefined;
    let error: unknown;
    let failed = false;
    try {
      value = visitSeq(v, new JsonSeq(this));
    } catch (e) {
      failed = true;
      error = e;
    }
    r.leave();
    let endError: unknown;
    let endFailed = false;
    try {
      r.endSeq();
    } catch (e) {
      endFailed = true;
      endError = e;
    }
    if (failed) throw error;
    if (endFailed) throw endError;
    return value as T;
  }

  private inMap<T>(v: Visitor<T>): T {
    const r = this.r;
    r.enter();
    r.eat();
    let value: T | undefined;
    let error: unknown;
    let failed = false;
    try {
      value = visitMap(v, new JsonMap(this));
    } catch (e) {
      failed = true;
      error = e;
    }
    r.leave();
    let endError: unknown;
    let endFailed = false;
    try {
      r.endMap();
    } catch (e) {
      endFailed = true;
      endError = e;
    }
    if (failed) throw error;
    if (endFailed) throw endError;
    return value as T;
  }

  any<T>(v: Visitor<T>): T {
    const r = this.r;
    const peek = this.peekOrEof();
    return this.fixed(() => {
      switch (peek) {
        case 0x6e:
          r.eat();
          r.parseIdent("ull");
          return visitUnit(v);
        case 0x74:
          r.eat();
          r.parseIdent("rue");
          return visitBool(v, true);
        case 0x66:
          r.eat();
          r.parseIdent("alse");
          return visitBool(v, false);
        case 0x2d:
          r.eat();
          return visitNumber(v, r.parseInteger(false));
        case 0x22:
          r.eat();
          return visitStr(v, r.parseStr());
        case 0x5b:
          return this.inSeq(v);
        case 0x7b:
          return this.inMap(v);
        default:
          if (peek >= 0x30 && peek <= 0x39) return visitNumber(v, r.parseInteger(true));
          throw r.peekError(JsonCode.expectedValue);
      }
    });
  }

  bool<T>(v: Visitor<T>): T {
    const r = this.r;
    const peek = this.peekOrEof();
    return this.fixed(() => {
      if (peek === 0x74) {
        r.eat();
        r.parseIdent("rue");
        return visitBool(v, true);
      }
      if (peek === 0x66) {
        r.eat();
        r.parseIdent("alse");
        return visitBool(v, false);
      }
      throw this.peekInvalidType(v.expecting);
    });
  }

  /// `deserialize_number`.
  private number<T>(v: Visitor<T>): T {
    const r = this.r;
    const peek = this.peekOrEof();
    return this.fixed(() => {
      if (peek === 0x2d) {
        r.eat();
        return visitNumber(v, r.parseInteger(false));
      }
      if (peek >= 0x30 && peek <= 0x39) return visitNumber(v, r.parseInteger(true));
      throw this.peekInvalidType(v.expecting);
    });
  }

  int<T>(_name: IntName, v: Visitor<T>): T {
    return this.number(v);
  }
  float<T>(_name: "f32" | "f64", v: Visitor<T>): T {
    return this.number(v);
  }
  char<T>(v: Visitor<T>): T {
    return this.str(v);
  }
  str<T>(v: Visitor<T>): T {
    const r = this.r;
    const peek = this.peekOrEof();
    return this.fixed(() => {
      if (peek === 0x22) {
        r.eat();
        return visitStr(v, r.parseStr());
      }
      throw this.peekInvalidType(v.expecting);
    });
  }
  option<T>(v: Visitor<T>): T {
    const r = this.r;
    if (r.ws() === 0x6e) {
      r.eat();
      r.parseIdent("ull");
      return visitNone(v);
    }
    return visitSome(v, this);
  }
  unit<T>(v: Visitor<T>): T {
    const r = this.r;
    const peek = this.peekOrEof();
    return this.fixed(() => {
      if (peek === 0x6e) {
        r.eat();
        r.parseIdent("ull");
        return visitUnit(v);
      }
      throw this.peekInvalidType(v.expecting);
    });
  }
  seq<T>(v: Visitor<T>): T {
    const peek = this.peekOrEof();
    return this.fixed(() => {
      if (peek === 0x5b) return this.inSeq(v);
      throw this.peekInvalidType(v.expecting);
    });
  }
  tuple<T>(_len: number, v: Visitor<T>): T {
    return this.seq(v);
  }
  map<T>(v: Visitor<T>): T {
    const peek = this.peekOrEof();
    return this.fixed(() => {
      if (peek === 0x7b) return this.inMap(v);
      throw this.peekInvalidType(v.expecting);
    });
  }
  struct<T>(_name: string, _fields: readonly string[], v: Visitor<T>): T {
    const peek = this.peekOrEof();
    return this.fixed(() => {
      if (peek === 0x5b) return this.inSeq(v);
      if (peek === 0x7b) return this.inMap(v);
      throw this.peekInvalidType(v.expecting);
    });
  }
  enum<T>(_name: string, _variants: readonly string[], v: Visitor<T>): T {
    const r = this.r;
    const peek = r.ws();
    if (peek === 0x7b) {
      r.enter();
      r.eat();
      let value: T;
      try {
        value = visitEnum(v, new JsonVariant(this));
      } finally {
        r.leave();
      }
      const b = r.ws();
      if (b === 0x7d) {
        r.eat();
        return value;
      }
      if (b === undefined) throw r.error(JsonCode.eofObject);
      throw r.error(JsonCode.expectedValue);
    }
    if (peek === 0x22) return visitEnum(v, new JsonUnitVariant(this));
    if (peek === undefined) throw r.peekError(JsonCode.eofValue);
    throw r.peekError(JsonCode.expectedValue);
  }
  identifier<T>(v: Visitor<T>): T {
    return this.str(v);
  }
  ignored(): void {
    this.r.ignoreValue();
  }
  content(): Content {
    return this.any(contentVisitor);
  }
}

class JsonSeq implements SeqAccess {
  state = { first: true };
  constructor(readonly de: JsonDe) {}
  next<T>(seed: Seed<T>): { value: T } | undefined {
    if (!this.de.r.hasNextElement(this.state)) return undefined;
    return { value: seed(this.de) };
  }
}

class JsonMap implements MapAccess {
  state = { first: true };
  constructor(readonly de: JsonDe) {}
  nextKey<T>(seed: Seed<T>): { value: T } | undefined {
    if (!this.de.r.hasNextKey(this.state)) return undefined;
    return { value: seed(new MapKeyDe(this.de)) };
  }
  nextValue<T>(seed: Seed<T>): T {
    this.de.r.parseObjectColon();
    return seed(this.de);
  }
}

/// serde_json's `VariantAccess` (`{"Variant": value}`).
class JsonVariant implements EnumAccess, VariantAccess {
  constructor(readonly de: JsonDe) {}
  variant<T>(seed: Seed<T>): [T, VariantAccess] {
    const r = this.de.r;
    const b = r.ws();
    if (b === 0x7d) throw r.peekError(JsonCode.expectedValue);
    if (b === undefined) throw r.peekError(JsonCode.eofObject);
    if (b !== 0x22) throw r.peekError(JsonCode.keyMustBeAString);
    let value: T;
    try {
      value = seed(new MapKeyDe(this.de));
    } catch (e) {
      throw r.fixPosition(e);
    }
    r.parseObjectColon();
    return [value, this];
  }
  unit(): void {
    this.de.unit(unitVisitor);
  }
  newtype<T>(seed: Seed<T>): T {
    return seed(this.de);
  }
  struct<T>(fields: readonly string[], v: Visitor<T>): T {
    return this.de.struct("", fields, v);
  }
}

/// serde_json's `UnitVariantAccess` (`"Variant"`).
class JsonUnitVariant implements EnumAccess, VariantAccess {
  constructor(readonly de: JsonDe) {}
  variant<T>(seed: Seed<T>): [T, VariantAccess] {
    return [seed(this.de), this];
  }
  unit(): void {}
  newtype<T>(): T {
    throw invalidType(Unexpected.unitVariant, "newtype variant");
  }
  struct<T>(): T {
    throw invalidType(Unexpected.unitVariant, "struct variant");
  }
}

/// serde_json's `MapKey`: an object key (the reader is at its opening quote).
class MapKeyDe implements De {
  constructor(readonly de: JsonDe) {}
  any<T>(v: Visitor<T>): T {
    const r = this.de.r;
    r.eat();
    return visitStr(v, r.parseStr());
  }
  bool<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  int<T>(_name: IntName, v: Visitor<T>): T {
    const r = this.de.r;
    r.eat();
    const p = r.peek();
    if (p === undefined || !((p >= 0x30 && p <= 0x39) || p === 0x2d)) throw r.error(JsonCode.expectedNumericKey);
    return this.numericKey(v);
  }
  private numericKey<T>(v: Visitor<T>): T {
    const r = this.de.r;
    const value = this.de.float("f64", v);
    if (r.peek() === 0x22) r.eat();
    else throw r.peekError(JsonCode.expectedDoubleQuote);
    return value;
  }
  float<T>(_name: "f32" | "f64", v: Visitor<T>): T {
    return this.int("i64", v);
  }
  char<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  str<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  option<T>(v: Visitor<T>): T {
    return visitSome(v, this);
  }
  unit<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  seq<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  tuple<T>(_len: number, v: Visitor<T>): T {
    return this.any(v);
  }
  map<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  struct<T>(_name: string, _fields: readonly string[], v: Visitor<T>): T {
    return this.any(v);
  }
  enum<T>(name: string, variants: readonly string[], v: Visitor<T>): T {
    return this.de.enum(name, variants, v);
  }
  identifier<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  ignored(): void {
    this.any({ expecting: "", str: () => null });
  }
  content(): Content {
    return this.any(contentVisitor);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// `Deserialize` for each Rust shape (what serde and serde_derive generate).

/// The value an `Option` is `None` with, before the field decides how to show it.
const NONE = Symbol("None");

const INT_RANGE: Record<IntName, [bigint, bigint]> = {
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

function intVisitor(name: IntName, bigint: boolean): Visitor<unknown> {
  const [min, max] = INT_RANGE[name];
  const ok = (n: number | bigint, signed: boolean): unknown => {
    const b = typeof n === "bigint" ? n : BigInt(n);
    if (b < min || b > max) throw invalidValue(Unexpected.int(n), name);
    void signed;
    if (bigint) return b;
    return typeof n === "number" ? n : Number(n);
  };
  return { expecting: name, u64: (n) => ok(n, false), i64: (n) => ok(n, true) };
}

function floatVisitor(name: "f32" | "f64"): Visitor<unknown> {
  const conv = (n: number): number => (name === "f32" ? Math.fround(n) : n);
  return { expecting: name, u64: (n) => conv(Number(n)), i64: (n) => conv(Number(n)), f64: (n) => conv(n) };
}

const boolVisitor: Visitor<unknown> = { expecting: "a boolean", bool: (b) => b };
const stringVisitor: Visitor<string> = { expecting: "a string", str: (s) => s };
const charVisitor: Visitor<unknown> = {
  expecting: "a character",
  str: (s) => {
    if ([...s].length === 1) return s;
    throw invalidValue(Unexpected.str(s), "a character");
  },
};

/// `serde_json::Value`'s visitor (json.ts's `Value` shapes).
const valueVisitor: Visitor<unknown> = {
  expecting: "any valid JSON value",
  bool: (b) => b,
  u64: (n) => (typeof n === "number" ? n : JSON.rawJSON(n.toString())),
  i64: (n) => (typeof n === "number" ? n : JSON.rawJSON(n.toString())),
  f64: (n) => valueOfFloat(n),
  str: (s) => s,
  unit: () => null,
  none: () => null,
  some: (d) => d.any(valueVisitor),
  seq: (a) => {
    const out: unknown[] = [];
    for (let e = a.next(valueSeed); e !== undefined; e = a.next(valueSeed)) out.push(e.value);
    return out;
  },
  map: (a) => {
    const entries = new Map<string, unknown>();
    for (let k = a.nextKey(keySeed); k !== undefined; k = a.nextKey(keySeed)) entries.set(k.value, a.nextValue(valueSeed));
    return sortedObject(entries);
  },
};
const valueSeed: Seed<unknown> = (d) => d.any(valueVisitor);
const keySeed: Seed<string> = (d) => d.str(stringVisitor);

function applyOut(type: SerdeType, value: unknown): unknown {
  if (type.out === undefined) return value;
  try {
    return type.out(value);
  } catch (e) {
    if (e instanceof JsonError) throw e;
    if (e instanceof CustomOut) throw custom(e.message);
    throw custom(e instanceof Error ? e.message : String(e));
  }
}

/// `T::deserialize(d)` for the Rust type `type`.
export function deserialize(type: SerdeType, d: De): unknown {
  const value = SCALAR.has(type.kind) ? deserializeScalar(type, d) : applyOut(type, deserializeRaw(type, d));
  if (type.after === undefined) return value;
  try {
    return type.after(value);
  } catch (e) {
    if (e instanceof JsonError) throw e;
    throw custom(e instanceof Error ? e.message : String(e));
  }
}

const SCALAR = new Set(["bool", "int", "float", "string", "char", "str"]);

/// A visitor whose results go through `post` inside the visit (where a Rust type's own checks run).
function mapped<T>(v: Visitor<T>, post: (value: T) => unknown): Visitor<unknown> {
  const out: Visitor<unknown> = { expecting: v.expecting };
  if (v.bool) out.bool = (x) => post((v.bool as (x: boolean) => T)(x));
  if (v.u64) out.u64 = (x) => post((v.u64 as (x: number | bigint) => T)(x));
  if (v.i64) out.i64 = (x) => post((v.i64 as (x: number | bigint) => T)(x));
  if (v.f64) out.f64 = (x) => post((v.f64 as (x: number) => T)(x));
  if (v.str) out.str = (x) => post((v.str as (x: string) => T)(x));
  return out;
}

/// Scalars: a zod transform runs inside the visitor, so its error gets the position right after the token,
/// as a Rust type's own parsing would.
function deserializeScalar(type: SerdeType, d: De): unknown {
  const post = (value: unknown): unknown => applyOut(type, value);
  switch (type.kind) {
    case "bool":
      return d.bool(mapped(boolVisitor, post));
    case "int":
      return d.int(type.name, mapped(intVisitor(type.name, type.bigint), post));
    case "float":
      return d.float(type.name, mapped(floatVisitor(type.name), post));
    case "string":
      return d.str(mapped(stringVisitor, post));
    case "char":
      return d.char(mapped(charVisitor, post));
    case "str": {
      const parse = type.parse;
      return d.str({
        expecting: type.expecting,
        str: (s) => {
          let value: unknown;
          try {
            value = parse(s);
          } catch (e) {
            if (e instanceof JsonError) throw e;
            throw custom(e instanceof Error ? e.message : String(e));
          }
          return post(value);
        },
      });
    }
    default:
      return applyOut(type, deserializeRaw(type, d));
  }
}

function deserializeRaw(type: SerdeType, d: De): unknown {
  switch (type.kind) {
    case "value":
      return d.any(valueVisitor);
    case "unit":
      return d.unit(unitVisitor);
    case "bool":
    case "int":
    case "float":
    case "string":
    case "char":
    case "str":
      return deserializeScalar({ ...type, out: undefined }, d);
    case "option": {
      const inner = type.inner;
      const out = d.option<unknown>({
        expecting: "option",
        none: () => NONE,
        unit: () => NONE,
        some: (sd) => deserialize(inner, sd),
      });
      // A `deserialize_with` hook (an outer stage) is called for null as well, and sees it as zod would: `null`.
      if (out === NONE) return type.out === undefined ? type.nullOut : null;
      return out;
    }
    case "seq": {
      const inner = type.inner;
      const seed: Seed<unknown> = (sd) => deserialize(inner, sd);
      return d.seq({
        expecting: "a sequence",
        seq: (a) => {
          const out: unknown[] = [];
          for (let e = a.next(seed); e !== undefined; e = a.next(seed)) out.push(e.value);
          return out;
        },
      });
    }
    case "tuple": {
      const items = type.items;
      const expecting = `a tuple of size ${items.length}`;
      return d.tuple(items.length, {
        expecting,
        seq: (a) =>
          items.map((item, i) => {
            const e = a.next((sd) => deserialize(item, sd));
            if (e === undefined) throw invalidLength(i, expecting);
            return e.value;
          }),
      });
    }
    case "map": {
      const value = type.value;
      const seed: Seed<unknown> = (sd) => deserialize(value, sd);
      const key = type.key;
      if (key !== undefined) return d.map({ expecting: "a map", map: (a) => typedKeys(a, key, seed) });
      return d.map({
        expecting: "a map",
        map: (a) => {
          const entries = new Map<string, unknown>();
          for (let k = a.nextKey(keySeed); k !== undefined; k = a.nextKey(keySeed)) entries.set(k.value, a.nextValue(seed));
          return sortedObject(entries);
        },
      });
    }
    case "struct":
      return deserializeStruct(type, d);
    case "enum":
      return deserializeUnitEnum(type.name, type.variants, d, type.other);
    case "external":
      return deserializeExternal(type, d);
    case "tagged":
      return deserializeTagged(type, d);
    case "adjacent":
      return deserializeAdjacent(type, d);
    case "untagged": {
      const content = d.content();
      for (const variant of type.variants) {
        try {
          // Untagged struct variants have no `visit_seq`.
          if (variant.kind === "struct" && !variant.flatten) {
            return applyOut(variant, new ContentDe(content).any(structVisitor(variant, `struct variant ${type.name}`, false)));
          }
          return deserialize(variant, new ContentDe(content));
        } catch (e) {
          if (!(e instanceof JsonError)) throw e;
        }
      }
      throw custom(`data did not match any variant of untagged enum ${type.name}`);
    }
    case "custom": {
      const value = d.any(valueVisitor);
      try {
        return type.fn(value);
      } catch (e) {
        if (e instanceof JsonError) throw e;
        throw custom(e instanceof Error ? e.message : String(e));
      }
    }
  }
}

/// `Ord` of map keys: numbers by value, the rest as text.
function keyOrder(x: unknown, y: unknown): number {
  if ((typeof x === "number" || typeof x === "bigint") && (typeof y === "number" || typeof y === "bigint")) {
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return compareUtf8(String(x), String(y));
}

/// A `BTreeMap<K, V>` with a key type other than `String`: keys in `K`'s order, written as text.
function typedKeys(a: MapAccess, key: SerdeType, seed: Seed<unknown>): Record<string, unknown> {
  const typedSeed: Seed<unknown> = (kd) => deserialize(key, kd);
  const entries: [unknown, unknown][] = [];
  for (let k = a.nextKey(typedSeed); k !== undefined; k = a.nextKey(typedSeed)) {
    const value = a.nextValue(seed);
    const at = entries.findIndex(([e]) => e === k.value);
    if (at >= 0) entries.splice(at, 1);
    entries.push([k.value, value]);
  }
  entries.sort(([x], [y]) => keyOrder(x, y));
  return sortedObject(new Map(entries.map(([k, v]) => [String(k), v])));
}

type StructType = Extract<SerdeType, { kind: "struct" }>;

/// A struct's field identifier: a field index, `ignore`, or the key text for `flatten`.
function fieldVisitor(type: StructType, names: readonly string[]): Visitor<number | string | null> {
  return {
    expecting: "field identifier",
    str: (s) => {
      const i = names.indexOf(s);
      if (i >= 0) return i;
      if (type.flatten) return s;
      if (type.deny) throw unknownField(s, names);
      return null;
    },
    u64: (n) => {
      const i = Number(n);
      if (i < names.length) return i;
      if (type.flatten) return null;
      if (type.deny) throw invalidValue(Unexpected.int(n), `field index 0 <= i < ${names.length}`);
      return null;
    },
  };
}

function structVisitor(type: StructType, expecting: string, seq = true): Visitor<unknown> {
  const own = type.fields.filter((f) => !f.flatten);
  const names = own.map((f) => f.key);
  const fieldIds = fieldVisitor(type, names);
  const idSeed: Seed<number | string | null> = (d) => d.identifier(fieldIds);
  const visitor: Visitor<unknown> = {
    expecting,
    map: (a) => {
      const values = new Map<number, unknown>();
      const collect: ([Content, Content] | undefined)[] = [];
      if (type.deny && names.length === 0 && !type.flatten) {
        a.nextKey(idSeed);
      } else {
        for (let k = a.nextKey(idSeed); k !== undefined; k = a.nextKey(idSeed)) {
          const id = k.value;
          if (typeof id === "number") {
            const field = own[id] as Field;
            if (values.has(id)) throw custom(`duplicate field \`${field.key}\``);
            values.set(id, a.nextValue((d) => deserialize(field.type, d)));
          } else if (typeof id === "string") {
            collect.push([{ t: "str", v: id }, a.nextValue((d) => d.content())]);
          } else {
            a.nextValue((d) => d.ignored());
          }
        }
      }
      const out: Record<string, unknown> = {};
      const set = (key: string, value: unknown): void => {
        if (value === undefined) return;
        if (key === "__proto__") {
          Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
        } else out[key] = value;
      };
      for (const field of type.fields) {
        if (field.flatten) continue;
        const id = own.indexOf(field);
        if (values.has(id)) {
          set(field.key, values.get(id));
        } else {
          set(field.key, missing(field));
        }
      }
      for (const field of type.fields) {
        if (!field.flatten) continue;
        set(field.key, deserialize(field.type, new FlatMapDe(collect)));
      }
      if (type.flatten && type.deny) {
        const left = collect.find((e) => e !== undefined);
        if (left !== undefined) {
          throw custom(left[0].t === "str" ? `unknown field \`${left[0].v}\`` : "unexpected map key");
        }
      }
      return orderLike(type, out);
    },
  };
  if (!type.flatten && seq) {
    visitor.seq = (a) => {
      const count = own.length;
      const seqExpecting = count === 1 ? `${expecting} with 1 element` : `${expecting} with ${count} elements`;
      const out: Record<string, unknown> = {};
      own.forEach((field, i) => {
        const e = a.next((d) => deserialize(field.type, d));
        let value: unknown;
        if (e !== undefined) value = e.value;
        else if (field.missing === "default") value = field.fallback();
        else if (type.containerDefault) value = undefined;
        else throw invalidLength(i, seqExpecting);
        if (value !== undefined) out[field.key] = value;
      });
      return out;
    };
  }
  return visitor;
}

function orderLike(type: StructType, out: Record<string, unknown>): Record<string, unknown> {
  void type;
  return out;
}

/// What a missing field becomes (`missing_field`, `Default::default()`, or `None`).
function missing(field: Field): unknown {
  if (field.missing === "default") return field.fallback();
  if (field.missing === "none") return undefined;
  throw custom(`missing field \`${field.key}\``);
}

function deserializeStruct(type: StructType, d: De): unknown {
  const visitor = structVisitor(type, `struct ${type.name}`);
  if (type.flatten) return d.map(visitor);
  return d.struct(
    type.name,
    type.fields.map((f) => f.key),
    visitor,
  );
}

/// The variant identifier; `other` is the index of a `#[serde(other)]` variant, which every unknown name or
/// index reads as.
function variantIdVisitor(names: readonly string[], other?: number): Visitor<number> {
  return {
    expecting: "variant identifier",
    str: (s) => {
      const i = names.indexOf(s);
      if (i >= 0) return i;
      if (other !== undefined) return other;
      throw unknownVariant(s, names);
    },
    u64: (n) => {
      const i = Number(n);
      if (i < names.length) return i;
      if (other !== undefined) return other;
      throw invalidValue(Unexpected.int(n), `variant index 0 <= i < ${names.length}`);
    },
  };
}

function deserializeUnitEnum(name: string, variants: string[], d: De, other?: number): unknown {
  const ids = variantIdVisitor(variants, other);
  return d.enum(name, variants, {
    expecting: `enum ${name}`,
    enum: (a) => {
      const [i, access] = a.variant((vd) => vd.identifier(ids));
      access.unit();
      return variants[i];
    },
  });
}

function deserializeExternal(type: Extract<SerdeType, { kind: "external" }>, d: De): unknown {
  const names = type.variants.map((v) => v.name);
  const ids = variantIdVisitor(names);
  return d.enum(type.name, names, {
    expecting: `enum ${type.name}`,
    enum: (a) => {
      const [i, access] = a.variant((vd) => vd.identifier(ids));
      const variant = type.variants[i] as Variant;
      if (variant.type === null) {
        access.unit();
        return variant.name;
      }
      const vt = variant.type;
      if (variant.newtype) return { [variant.name]: access.newtype((nd) => deserialize(vt, nd)) };
      if (vt.kind !== "struct") return { [variant.name]: access.newtype((nd) => deserialize(vt, nd)) };
      const value = access.struct(
        vt.fields.map((f) => f.key),
        structVisitor(vt, `struct variant ${type.name}::${variant.ident}`),
      );
      return { [variant.name]: applyOut(vt, value) };
    },
  });
}

function taggedOutput(tag: string, variant: Variant, value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { [tag]: variant.name };
  return { [tag]: variant.name, ...(value as Record<string, unknown>) };
}

function deserializeTagged(type: Extract<SerdeType, { kind: "tagged" }>, d: De): unknown {
  const names = type.variants.map((v) => v.name);
  const ids = variantIdVisitor(names);
  const idSeed: Seed<number> = (vd) => vd.identifier(ids);
  const TAG = Symbol("tag");
  const tagOrContent: Visitor<Content | typeof TAG> = {
    ...contentVisitor,
    str: (s) => (s === type.tag ? TAG : { t: "str", v: s }),
  } as Visitor<Content | typeof TAG>;
  const keySeedTag: Seed<Content | typeof TAG> = (kd) => kd.any(tagOrContent);
  const [index, content] = d.any<[number, Content]>({
    expecting: `internally tagged enum ${type.name}`,
    seq: (a) => {
      const tag = a.next(idSeed);
      if (tag === undefined) throw custom(`missing field \`${type.tag}\``);
      const rest: Content[] = [];
      for (let e = a.next((cd) => cd.content()); e !== undefined; e = a.next((cd) => cd.content())) rest.push(e.value);
      return [tag.value, { t: "seq", v: rest }];
    },
    map: (a) => {
      let tag: number | undefined;
      const entries: [Content, Content][] = [];
      for (let k = a.nextKey(keySeedTag); k !== undefined; k = a.nextKey(keySeedTag)) {
        if (k.value === TAG) {
          if (tag !== undefined) throw custom(`duplicate field \`${type.tag}\``);
          tag = a.nextValue(idSeed);
        } else {
          entries.push([k.value, a.nextValue((cd) => cd.content())]);
        }
      }
      if (tag === undefined) throw custom(`missing field \`${type.tag}\``);
      return [tag, { t: "map", v: entries }];
    },
  });
  const variant = type.variants[index] as Variant;
  const cd = new ContentDe(content);
  if (variant.type === null) {
    // `InternallyTaggedUnitVisitor`: a sequence is not read (the content deserializer then refuses items left).
    cd.any({
      expecting: `unit variant ${type.name}::${variant.name}`,
      unit: () => null,
      seq: () => null,
      map: (a) => {
        while (a.nextKey((kd) => kd.ignored()) !== undefined) a.nextValue((vd) => vd.ignored());
        return null;
      },
    });
    return { [type.tag]: variant.name };
  }
  const vt = variant.type;
  if (vt.kind === "struct") {
    const value = cd.any(structVisitor(vt, `struct variant ${type.name}::${variant.ident}`));
    return taggedOutput(type.tag, variant, applyOut(vt, value));
  }
  return taggedOutput(type.tag, variant, deserialize(vt, cd));
}

function deserializeAdjacent(type: Extract<SerdeType, { kind: "adjacent" }>, d: De): unknown {
  const names = type.variants.map((v) => v.name);
  const ids = variantIdVisitor(names);
  // `AdjacentlyTaggedEnumVariantSeed`: the tag through `deserialize_enum` as a unit variant.
  const tagSeed: Seed<number> = (td) =>
    td.enum(type.name, names, {
      expecting: `variant of enum ${type.name}`,
      enum: (a) => {
        const [i, access] = a.variant((vd) => vd.identifier(ids));
        access.unit();
        return i;
      },
    });
  // `__Seed`: the content as the variant's type (untagged-variant rules).
  const contentSeed =
    (index: number): Seed<unknown> =>
    (cd) => {
      const variant = type.variants[index] as Variant;
      if (variant.type === null) {
        cd.any({ expecting: `unit variant ${type.name}::${variant.ident}`, unit: () => null, none: () => null });
        return { [type.tag]: variant.name };
      }
      const vt = variant.type;
      const value =
        vt.kind === "struct"
          ? applyOut(vt, cd.any(structVisitor(vt, `struct variant ${type.name}::${variant.ident}`, false)))
          : deserialize(vt, cd);
      return { [type.tag]: variant.name, [type.content]: value };
    };
  const missingContent = (index: number): unknown => {
    const variant = type.variants[index] as Variant;
    if (variant.type === null) return { [type.tag]: variant.name };
    if (variant.newtype && variant.type.kind === "option") return { [type.tag]: variant.name };
    throw custom(`missing field \`${type.content}\``);
  };
  const deny = type.deny;
  const keyVisitor: Visitor<0 | 1 | 2> = {
    expecting: `${rustDebugStr(type.tag)} or ${rustDebugStr(type.content)}`,
    str: (s) => {
      if (s === type.tag) return 0;
      if (s === type.content) return 1;
      if (deny) throw invalidValue(Unexpected.str(s), `${rustDebugStr(type.tag)} or ${rustDebugStr(type.content)}`);
      return 2;
    },
    u64: (n) => {
      if (n === 0 || n === 0n) return 0;
      if (n === 1 || n === 1n) return 1;
      return 2;
    },
  };
  const relevant = (a: MapAccess): 0 | 1 | undefined => {
    for (let k = a.nextKey((kd) => kd.identifier(keyVisitor)); k !== undefined; k = a.nextKey((kd) => kd.identifier(keyVisitor))) {
      if (k.value !== 2) return k.value;
      a.nextValue((vd) => vd.ignored());
    }
    return undefined;
  };
  const remaining = (a: MapAccess, ret: unknown): unknown => {
    const k = relevant(a);
    if (k === 0) throw custom(`duplicate field \`${type.tag}\``);
    if (k === 1) throw custom(`duplicate field \`${type.content}\``);
    return ret;
  };
  const expecting = `adjacently tagged enum ${type.name}`;
  return d.struct(type.name, [type.tag, type.content], {
    expecting,
    map: (a) => {
      const first = relevant(a);
      if (first === 0) {
        const index = a.nextValue(tagSeed);
        const next = relevant(a);
        if (next === 0) throw custom(`duplicate field \`${type.tag}\``);
        if (next === 1) return remaining(a, a.nextValue(contentSeed(index)));
        return missingContent(index);
      }
      if (first === 1) {
        const content = a.nextValue((cd) => cd.content());
        const next = relevant(a);
        if (next === 0) {
          const index = a.nextValue(tagSeed);
          return remaining(a, contentSeed(index)(new ContentDe(content)));
        }
        if (next === 1) throw custom(`duplicate field \`${type.content}\``);
        throw custom(`missing field \`${type.tag}\``);
      }
      throw custom(`missing field \`${type.tag}\``);
    },
    seq: (a) => {
      const tag = a.next(tagSeed);
      if (tag === undefined) throw invalidLength(0, expecting);
      const ret = a.next(contentSeed(tag.value));
      if (ret === undefined) throw invalidLength(1, expecting);
      return ret.value;
    },
  });
}
