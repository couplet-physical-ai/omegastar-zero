//! serde_json's `Deserializer` for `Value` (`serde_json::from_value`): the same derive visitors as JSON text, but
//! read from json.ts `Value` shapes (plain numbers, `F64`, raw big integers, objects visited in key order) and
//! with errors that carry no line or column.

import { compareUtf8, F64, JsonCode, JsonError, JsonReader, type ParserNumber } from "../json.ts";
import {
  type Content,
  contentVisitor,
  custom,
  type De,
  type EnumAccess,
  invalidLength,
  invalidType,
  invalidValue,
  type MapAccess,
  type Seed,
  type SeqAccess,
  Unexpected,
  type VariantAccess,
  type Visitor,
  visitBool,
  visitEnum,
  visitF64,
  visitI64,
  visitMap,
  visitNone,
  visitSeq,
  visitSome,
  visitStr,
  visitU64,
  visitUnit,
} from "./de.ts";
import type { IntName } from "./schema.ts";

const U64_MAX = 18_446_744_073_709_551_615n;
const I64_MIN = -9_223_372_036_854_775_808n;
const INTEGER = /^-?(?:0|[1-9][0-9]*)$/;

function fromBig(n: bigint): ParserNumber {
  if (n > U64_MAX || n < I64_MIN) return { kind: "f64", value: Number(n) };
  const value = n >= -9_007_199_254_740_991n && n <= 9_007_199_254_740_991n ? Number(n) : n;
  return { kind: n >= 0n ? "u64" : "i64", value };
}

/// The `Number` a json.ts value holds (`PosInt`, `NegInt` or `Float`), or `undefined` when it is no number.
export function numberOf(value: unknown): ParserNumber | undefined {
  if (typeof value === "number") {
    if (Number.isInteger(value) && !Object.is(value, -0)) {
      if (Number.isSafeInteger(value)) return { kind: value >= 0 ? "u64" : "i64", value };
      return fromBig(BigInt(value));
    }
    return { kind: "f64", value };
  }
  if (typeof value === "bigint") return fromBig(value);
  if (value instanceof F64) return { kind: "f64", value: value.value };
  if (value !== null && typeof value === "object" && JSON.isRawJSON(value)) {
    const text = (value as { rawJSON: string }).rawJSON;
    if (INTEGER.test(text)) return fromBig(BigInt(text));
    return { kind: "f64", value: Number(text) };
  }
  return undefined;
}

function isMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && numberOf(value) === undefined;
}

/// `Value::unexpected`.
function unexpectedOf(value: unknown): string {
  if (value === null || value === undefined) return Unexpected.unit;
  if (typeof value === "boolean") return Unexpected.bool(value);
  if (typeof value === "string") return Unexpected.str(value);
  if (Array.isArray(value)) return Unexpected.seq;
  const n = numberOf(value);
  if (n !== undefined) return n.kind === "f64" ? Unexpected.float(n.value) : Unexpected.int(n.value);
  return Unexpected.map;
}

function visitNumber<T>(v: Visitor<T>, n: ParserNumber): T {
  if (n.kind === "f64") return visitF64(v, n.value);
  if (n.kind === "u64") return visitU64(v, n.value);
  return visitI64(v, n.value);
}

/// The entries of a map in `BTreeMap` order, `undefined` fields left out.
function entriesOf(map: Record<string, unknown>): [string, unknown][] {
  return Object.keys(map)
    .filter((k) => map[k] !== undefined)
    .toSorted(compareUtf8)
    .map((k) => [k, map[k]]);
}

/// `visit_array`: every element must be taken.
function visitArray<T>(items: readonly unknown[], v: Visitor<T>): T {
  let index = 0;
  const access: SeqAccess = {
    next: (seed) => {
      if (index >= items.length) return undefined;
      const item = items[index];
      index += 1;
      return { value: seed(new ValueDe(item)) };
    },
  };
  const value = visitSeq(v, access);
  if (index < items.length) throw invalidLength(items.length, "fewer elements in array");
  return value;
}

/// `Map::deserialize_any` (`visit_object`): every entry must be taken.
function visitObject<T>(map: Record<string, unknown>, v: Visitor<T>): T {
  const entries = entriesOf(map);
  let index = 0;
  let pending: { value: unknown } | undefined;
  const access: MapAccess = {
    nextKey: (seed) => {
      const entry = entries[index];
      if (entry === undefined) return undefined;
      index += 1;
      pending = { value: entry[1] };
      return { value: seed(new MapKeyDe(entry[0])) };
    },
    nextValue: (seed) => {
      const value = pending;
      pending = undefined;
      if (value === undefined) throw custom("value is missing");
      return seed(new ValueDe(value.value));
    },
  };
  const value = visitMap(v, access);
  if (index < entries.length) throw invalidLength(entries.length, "fewer elements in map");
  return value;
}

/// `impl Deserializer for Value`.
export class ValueDe implements De {
  constructor(readonly v: unknown) {}

  private invalid(expecting: string): JsonError {
    return invalidType(unexpectedOf(this.v), expecting);
  }

  any<T>(v: Visitor<T>): T {
    const value = this.v;
    if (value === null || value === undefined) return visitUnit(v);
    if (typeof value === "boolean") return visitBool(v, value);
    if (typeof value === "string") return visitStr(v, value);
    if (Array.isArray(value)) return visitArray(value, v);
    const n = numberOf(value);
    if (n !== undefined) return visitNumber(v, n);
    return visitObject(value as Record<string, unknown>, v);
  }
  bool<T>(v: Visitor<T>): T {
    if (typeof this.v === "boolean") return visitBool(v, this.v);
    throw this.invalid(v.expecting);
  }
  private number<T>(v: Visitor<T>): T {
    const n = numberOf(this.v);
    if (n !== undefined) return visitNumber(v, n);
    throw this.invalid(v.expecting);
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
    if (typeof this.v === "string") return visitStr(v, this.v);
    throw this.invalid(v.expecting);
  }
  option<T>(v: Visitor<T>): T {
    if (this.v === null || this.v === undefined) return visitNone(v);
    return visitSome(v, this);
  }
  unit<T>(v: Visitor<T>): T {
    if (this.v === null || this.v === undefined) return visitUnit(v);
    throw this.invalid(v.expecting);
  }
  seq<T>(v: Visitor<T>): T {
    if (Array.isArray(this.v)) return visitArray(this.v, v);
    throw this.invalid(v.expecting);
  }
  tuple<T>(_len: number, v: Visitor<T>): T {
    return this.seq(v);
  }
  map<T>(v: Visitor<T>): T {
    if (isMap(this.v)) return visitObject(this.v, v);
    throw this.invalid(v.expecting);
  }
  struct<T>(_name: string, _fields: readonly string[], v: Visitor<T>): T {
    if (Array.isArray(this.v)) return visitArray(this.v, v);
    if (isMap(this.v)) return visitObject(this.v, v);
    throw this.invalid(v.expecting);
  }
  enum<T>(_name: string, _variants: readonly string[], v: Visitor<T>): T {
    const value = this.v;
    if (typeof value === "string") return visitEnum(v, new ValueEnum(value, undefined));
    if (isMap(value)) {
      const entries = entriesOf(value);
      const first = entries[0];
      if (first === undefined || entries.length > 1) throw invalidValue(Unexpected.map, "map with a single key");
      return visitEnum(v, new ValueEnum(first[0], { value: first[1] }));
    }
    throw invalidType(unexpectedOf(value), "string or map");
  }
  identifier<T>(v: Visitor<T>): T {
    return this.str(v);
  }
  ignored(): void {}
  content(): Content {
    return this.any(contentVisitor);
  }
}

const unitVisitor: Visitor<null> = { expecting: "unit", unit: () => null };

/// `EnumDeserializer` and `VariantDeserializer`.
class ValueEnum implements EnumAccess, VariantAccess {
  constructor(
    readonly name: string,
    readonly value: { value: unknown } | undefined,
  ) {}
  variant<T>(seed: Seed<T>): [T, VariantAccess] {
    return [seed(new StringDe(this.name)), this];
  }
  unit(): void {
    if (this.value !== undefined) new ValueDe(this.value.value).unit(unitVisitor);
  }
  newtype<T>(seed: Seed<T>): T {
    if (this.value === undefined) throw invalidType(Unexpected.unitVariant, "newtype variant");
    return seed(new ValueDe(this.value.value));
  }
  struct<T>(_fields: readonly string[], v: Visitor<T>): T {
    if (this.value === undefined) throw invalidType(Unexpected.unitVariant, "struct variant");
    const inner = this.value.value;
    if (isMap(inner)) return visitObject(inner, v);
    throw invalidType(unexpectedOf(inner), "struct variant");
  }
}

/// serde's `StringDeserializer` (an enum's variant name): every call visits the string.
class StringDe implements De {
  constructor(readonly s: string) {}
  any<T>(v: Visitor<T>): T {
    return visitStr(v, this.s);
  }
  bool<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  int<T>(_name: IntName, v: Visitor<T>): T {
    return this.any(v);
  }
  float<T>(_name: "f32" | "f64", v: Visitor<T>): T {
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
  tuple<T>(_len: number, v: Visitor<T>): T {
    return this.any(v);
  }
  map<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  struct<T>(_name: string, _fields: readonly string[], v: Visitor<T>): T {
    return this.any(v);
  }
  enum<T>(_name: string, _variants: readonly string[], v: Visitor<T>): T {
    return visitEnum(v, new ValueEnum(this.s, undefined));
  }
  identifier<T>(v: Visitor<T>): T {
    return this.any(v);
  }
  ignored(): void {}
  content(): Content {
    return { t: "str", v: this.s };
  }
}

/// `MapKeyDeserializer`: an object key; numbers are read from its text (`deserialize_numeric_key`).
class MapKeyDe extends StringDe {
  override option<T>(v: Visitor<T>): T {
    return visitSome(v, this);
  }
  override bool<T>(v: Visitor<T>): T {
    if (this.s === "true") return visitBool(v, true);
    if (this.s === "false") return visitBool(v, false);
    throw invalidType(Unexpected.str(this.s), v.expecting);
  }
  private numeric<T>(v: Visitor<T>): T {
    const reader = new JsonReader(new TextEncoder().encode(this.s));
    const first = reader.peek();
    if (first === undefined || !((first >= 0x30 && first <= 0x39) || first === 0x2d)) {
      throw new JsonError(JsonCode.expectedNumericKey, 0, 0, "syntax");
    }
    let n: ParserNumber;
    if (first === 0x2d) {
      reader.eat();
      n = reader.parseInteger(false);
    } else n = reader.parseInteger(true);
    let value: T;
    try {
      value = visitNumber(v, n);
    } catch (e) {
      throw reader.fixPosition(e);
    }
    if (reader.peek() !== undefined) throw new JsonError(JsonCode.expectedNumericKey, 0, 0, "syntax");
    return value;
  }
  override int<T>(_name: IntName, v: Visitor<T>): T {
    return this.numeric(v);
  }
  override float<T>(_name: "f32" | "f64", v: Visitor<T>): T {
    return this.numeric(v);
  }
}
