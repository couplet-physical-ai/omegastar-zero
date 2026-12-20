//! The glue that makes zod decode as serde did.
//! A module's schema is zod plus `serde(…)` meta (see index.ts).
//! It is turned once into a zod schema that holds the Rust type's rules.
//!
//! Those rules are integer widths, `Option` (null and missing are `None`), field and container defaults,
//! `deny_unknown_fields`, flatten, the four enum representations and `#[serde(other)]`.
//! They also cover Rust's `FromStr` for query values and json.ts's number shapes.
//! There `F64` is a float token and raw JSON text an exact integer.
//!
//! zod validates.
//! Error texts are zod's, or our own where the glue raises them.
//! Structs, maps and tuples are read member by member in input order and stop at the first error, as serde did.
//! Input order is JSON text order from json.ts's `parseJsonOrdered`, query pairs in order, or a `Value` map in key
//! order.

import { z } from "zod";

import { compareUtf8, ENTRIES, F64, sortedObject, sortedValue, valueOfNumber, type ParserNumber } from "../json.ts";
import { parseIpAddr } from "../net.ts";
import { describeUuidError, parseUuid } from "../uuid.ts";
import { parseDateTime, parseDateTimeDb, parseNaiveDate } from "./chrono.ts";
import { parseRustBool, parseRustFloat, parseRustInt } from "./urlencoded.ts";

/// Rust integer types (`usize`/`isize` are 64-bit).
export type IntName = "u8" | "u16" | "u32" | "u64" | "usize" | "i8" | "i16" | "i32" | "i64" | "isize";

/// What `serde(schema, meta)` may say about the Rust side.
export interface SerdeMeta {
  /// The Rust type when zod cannot tell it: an integer or float name, `bool`, `string`, `char`, `uuid`,
  /// `datetime` (`DateTime<Utc>`), `date` (`NaiveDate`), `ip` (`IpAddr`), `value` (`serde_json::Value`), `unit`.
  type?:
    | IntName
    | "f32"
    | "f64"
    | "bool"
    | "string"
    | "char"
    | "uuid"
    | "datetime"
    | "datetimeDb"
    | "date"
    | "ip"
    | "value"
    | "unit";
  /// The struct or enum name (documentation only).
  name?: string;
  /// `#[serde(default)]`.
  /// On a wrapper around a field's type, as in `serde(T.nullish(), { default: true })`, or on a non-struct type, it
  /// is the field's own default: missing is the type's `Default`.
  /// On a `z.object` itself it is the struct's container default only: its own missing fields take their defaults.
  /// A field of that struct type is still required.
  default?: boolean;
  /// `#[serde(default)]` on a struct, wherever the meta sits.
  containerDefault?: boolean;
  /// `#[serde(default)]` on a field, whatever its type (also a struct type: missing = `Inner::default()`).
  fieldDefault?: boolean;
  /// `#[serde(flatten)]` on a field.
  flatten?: boolean;
  /// `#[serde(other)]` on a unit variant of a unit-variant enum: the wire name every unknown variant reads as.
  other?: string;
  /// `#[serde(deny_unknown_fields)]` (also `.strict()`).
  denyUnknownFields?: boolean;
  /// `#[serde(tag = "...")]` on a union (a discriminated union already names it).
  tag?: string;
  /// `#[serde(content = "...")]` with `tag`: an adjacently tagged enum.
  content?: string;
  /// `#[serde(untagged)]`.
  untagged?: boolean;
  /// An externally tagged enum with data: `z.union([z.literal("Unit"), z.object({ Variant: ... }).strict()])`.
  external?: boolean;
  /// `Option<Option<T>>` read with `deserialize_some`: missing = `undefined`, null = `null`.
  doubleOption?: boolean;
  /// The visitor's `expecting` text (documentation only).
  expecting?: string;
  /// A string type's parser: the value, or throw.
  parse?: (text: string) => unknown;
  /// A field with its own `Deserialize`: gets the `serde_json::Value`, returns the value or throws.
  custom?: (value: unknown) => unknown;
  /// `#[serde(deserialize_with)]` that reads the type, then checks the value.
  /// Return it or a replacement, or throw.
  /// Runs on present values only.
  check?: (value: unknown) => unknown;
}

/// What the input is.
/// - `text`: a JSON body. A wrong JSON type for an enum is serde_json's syntax error, 400.
/// - `value`: a `serde_json::Value`.
/// - `content`: serde's buffered content inside tagged and untagged enums and flattened fields.
///   It also takes a variant's index for an internal tag.
/// - `url`: query or form strings.
export type Mode = "text" | "value" | "content" | "url";

interface Def {
  type: string;
  format?: string;
  checks?: unknown[];
  innerType?: z.ZodType;
  in?: z.ZodType;
  out?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  catchall?: z.ZodType;
  element?: z.ZodType;
  items?: z.ZodType[];
  keyType?: z.ZodType;
  valueType?: z.ZodType;
  entries?: Record<string, string | number>;
  values?: unknown[];
  options?: z.ZodType[];
  discriminator?: string;
  transform?: (value: unknown, ctx: z.RefinementCtx) => unknown;
}

function internals(schema: z.ZodType): { def: Def; innerType: z.ZodType } {
  return Reflect.get(schema, "_zod") as unknown as { def: Def; innerType: z.ZodType };
}

function defOf(schema: z.ZodType): Def {
  return internals(schema).def;
}

/// `z.lazy`'s schema (zod caches the getter's result).
function lazyInner(schema: z.ZodType): z.ZodType {
  return internals(schema).innerType;
}

/// The `serde` meta of one schema node.
export function metaOf(schema: z.ZodType): SerdeMeta {
  const meta = (schema as unknown as { meta(): { serde?: SerdeMeta } | undefined }).meta();
  return meta?.serde ?? {};
}

// Wrappers and fields.

const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "readonly", "catch", "nonoptional", "pipe"]);
/// Meta keys that change the core type (the rest are about the field or the Option around it).
const CORE_KEYS = ["type", "containerDefault", "other", "denyUnknownFields", "tag", "content", "untagged", "external", "parse", "custom"] as const;

interface Unwrapped {
  core: z.ZodType;
  /// Every node's meta, outer ones winning.
  meta: SerdeMeta;
  option: boolean;
  zodDefault: z.ZodType | undefined;
  /// Pipe stages outside every Option wrapper (a `deserialize_with` hook: they see `None` as `null`).
  outs: z.ZodType[];
  /// Pipe stages inside an Option wrapper (the type's own `Deserialize`: present values only).
  innerOuts: z.ZodType[];
  fieldDefault: boolean;
  /// A wrapper's meta changes the core type, so the core cannot be shared.
  reshaped: boolean;
}

function unwrap(schema: z.ZodType): Unwrapped {
  const metas: SerdeMeta[] = [];
  const u: Unwrapped = { core: schema, meta: {}, option: false, zodDefault: undefined, outs: [], innerOuts: [], fieldDefault: false, reshaped: false };
  for (;;) {
    metas.push(metaOf(u.core));
    const def = defOf(u.core);
    if (!WRAPPERS.has(def.type)) break;
    if (def.type === "optional" || def.type === "nullable") u.option = true;
    if (def.type === "default" || def.type === "prefault") u.zodDefault ??= u.core;
    if (def.type === "pipe" && def.out !== undefined) (u.option ? u.innerOuts : u.outs).unshift(def.out);
    const next = def.type === "pipe" ? def.in : def.innerType;
    if (next === undefined) break;
    u.core = next;
  }
  const outer = metas.slice(0, -1);
  u.meta = Object.assign({}, ...metas.toReversed()) as SerdeMeta;
  u.option ||= u.meta.doubleOption === true;
  u.fieldDefault =
    u.meta.fieldDefault === true || outer.some((m) => m.default === true) || (metas.at(-1)?.default === true && defOf(u.core).type !== "object");
  u.reshaped = outer.some((m) => CORE_KEYS.some((k) => m[k] !== undefined));
  return u;
}

/// Whether a field's type is an `Option` (also behind `z.lazy`).
function isOption(schema: z.ZodType): boolean {
  const u = unwrap(schema);
  return u.option || (defOf(u.core).type === "lazy" && isOption(lazyInner(u.core)));
}

/// `Default::default()` of a type (`undefined` where Rust has no plain default here).
function rustDefault(schema: z.ZodType): unknown {
  const u = unwrap(schema);
  if (u.option || u.meta.custom !== undefined || u.meta.parse !== undefined) return undefined;
  const def = defOf(u.core);
  const t = u.meta.type ?? implicitType(def);
  if (t !== undefined) {
    if (t in RANGE) return def.type === "bigint" ? 0n : 0;
    return { f32: 0, f64: 0, bool: false, string: "", value: null, unit: null }[t as string];
  }
  switch (def.type) {
    case "array":
      return [];
    case "record":
    case "map":
      return {};
    case "tuple":
      return (def.items ?? []).map(rustDefault);
    case "object":
      return Object.fromEntries(Object.entries(def.shape ?? {}).flatMap(([k, s]) => (isOption(s) ? [] : [[k, rustDefault(s)]])));
    case "lazy":
      return rustDefault(lazyInner(u.core));
    default:
      return undefined;
  }
}

// Issues.

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function issue(ctx: z.RefinementCtx, text: string, path: PropertyKey[] = [], params?: Record<string, unknown>): never {
  ctx.addIssue({ code: "custom", message: text, path, params });
  return z.NEVER as never;
}

/// A wrong JSON type for an enum.
/// In a body serde_json refused it while peeking, a syntax error (400); elsewhere it is a data error.
function peek(ctx: z.RefinementCtx, mode: Mode): never {
  const text = "expected a variant name or an object with one key";
  return mode === "text" ? issue(ctx, text, [], { status: 400 }) : issue(ctx, text);
}

/// `fn` as a zod transform: a throw becomes an issue (serde's `Error::custom`).
function guard<T>(fn: (value: T, ctx: z.RefinementCtx) => unknown): (value: T, ctx: z.RefinementCtx) => unknown {
  return (value, ctx) => {
    try {
      return fn(value, ctx);
    } catch (e) {
      return issue(ctx, message(e));
    }
  };
}

/// `schema` over `value` inside a transform: the output, or its issues moved under `path` (serde_path_to_error's
/// segments: a map key, a sequence index, an enum variant).
function forward(ctx: z.RefinementCtx, schema: z.ZodType, value: unknown, path: PropertyKey[] = []): unknown {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  for (const i of r.error.issues) ctx.addIssue({ ...i, path: [...path, ...i.path] } as never);
  return z.NEVER;
}

/// [`forward`] over serde's buffered `Content`.
/// Internally tagged and untagged enums, flattened fields, and an adjacently tagged enum's content before its tag
/// read buffered content.
/// serde_path_to_error does not see inside it, so the first error is reported at the place the buffering started.
function buffered(ctx: z.RefinementCtx, schema: z.ZodType, value: unknown): unknown {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const first = r.error.issues[0];
  if (first !== undefined) ctx.addIssue({ ...first, path: [] } as never);
  return z.NEVER;
}

/// Names in backticks, comma separated.
function quoted(names: readonly string[]): string {
  return names.map((n) => `\`${n}\``).join(", ");
}

/// A required field the input lacks.
function missingField(key: string): string {
  return `\`${key}\` is required`;
}

/// A field the input gives twice.
function duplicateField(key: string): string {
  return `\`${key}\` is given more than once`;
}

/// A field the struct does not have.
function unknownField(key: string, names: readonly string[]): string {
  return names.length === 0 ? `\`${key}\` is not a known field; this takes no fields` : `\`${key}\` is not a known field; known fields: ${quoted(names)}`;
}

/// A name that is none of the enum's variants.
function unknownVariant(name: string, names: readonly string[]): string {
  return names.length === 0 ? `\`${name}\` is not a known variant` : `\`${name}\` is not a known variant; known variants: ${quoted(names)}`;
}

/// The text of a refused element count.
function elements(want: number, got: number): string {
  return `expected ${want} elements, got ${got}`;
}

const NOT_UNIT = "expected null for a variant without data";

// Numbers and values in json.ts shapes.

/// The JSON number a json.ts value holds.
/// Plain integers (not -0) and raw integer text are integers.
/// `F64`, fractions, -0, and integers beyond u64/i64 are floats, as serde_json reads them.
export function numberOf(value: unknown): ParserNumber | undefined {
  let big: bigint;
  if (typeof value === "number") {
    if (!Number.isInteger(value) || Object.is(value, -0)) return { kind: "f64", value };
    if (Number.isSafeInteger(value)) return { kind: value >= 0 ? "u64" : "i64", value };
    big = BigInt(value);
  } else if (typeof value === "bigint") big = value;
  else if (value instanceof F64) return { kind: "f64", value: value.value };
  else if (JSON.isRawJSON(value)) {
    const text = (value as { rawJSON: string }).rawJSON;
    if (!/^-?(?:0|[1-9][0-9]*)$/.test(text)) return { kind: "f64", value: Number(text) };
    big = BigInt(text);
  } else return undefined;
  if (big > RANGE.u64[1] || big < RANGE.i64[0]) return { kind: "f64", value: Number(big) };
  return { kind: big >= 0n ? "u64" : "i64", value: Number.isSafeInteger(Number(big)) ? Number(big) : big };
}

/// The input is JSON text (json.ts's `parseJsonOrdered`: objects in text order, `ENTRIES` for repeated keys).
let fromText = false;

/// A JSON object (not a number marker).
function isMap(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && numberOf(v) === undefined;
}

/// The members of a map in the order serde visits them.
/// That is JSON text order with repeated keys (`ENTRIES`), query pairs in order, or buffered content in its own order.
/// A `serde_json::Value` map is visited in its BTreeMap key order.
function entriesOf(v: Record<string, unknown>, mode: Mode): [string, unknown][] {
  const listed = (v as { [ENTRIES]?: [string, unknown][] })[ENTRIES];
  if (listed !== undefined) return listed;
  if (mode === "url") {
    const pairs = (v as { [PAIRS]?: [string, string][] })[PAIRS];
    if (pairs !== undefined) return pairs;
  }
  const entries = Object.entries(v);
  if (fromText) return entries;
  for (let i = 1; i < entries.length; i++) {
    if (compareUtf8((entries[i - 1] as [string, unknown])[0], (entries[i] as [string, unknown])[0]) > 0) {
      return entries.toSorted(([a], [b]) => compareUtf8(a, b));
    }
  }
  return entries;
}

/// A map of `entries` in that order (repeated keys kept in `ENTRIES`), for content handed on.
function entriesObject(entries: [string, unknown][]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, x] of entries) put(out, k, x);
  return Object.defineProperty(out, ENTRIES, { value: entries });
}

/// Number markers as plain numbers, so object schemas refuse them.
function unbox(v: unknown): unknown {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (numberOf(v)?.value ?? v) : v;
}

/// A `serde_json::Value` in json.ts shapes: keys sorted, integers exact, floats marked where JavaScript writes
/// them differently.
function toValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(toValue);
  const n = numberOf(v);
  if (n !== undefined) return valueOfNumber(n);
  if (!isMap(v)) return v;
  return sortedObject(new Map(Object.entries(v).flatMap(([k, x]) => (x === undefined ? [] : [[k, toValue(x)]]))));
}

const RANGE: Record<IntName, [bigint, bigint]> = {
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

/// A Rust `FromStr` result (`{ error }` = its text) as a value or a throw.
function rustStr<T>(parse: (text: string) => T | { error: string }): (text: string) => T {
  return (text) => {
    const r = parse(text);
    if (typeof r === "object" && r !== null && "error" in r) throw new Error(r.error);
    return r as T;
  };
}

function int(name: IntName, exact: boolean, mode: Mode): z.ZodType {
  const [lo, hi] = RANGE[name];
  const big =
    mode === "url"
      ? z.string().transform(guard(rustStr((s: string) => parseRustInt(s, name))))
      : z.preprocess((v) => {
          const n = numberOf(v);
          return n === undefined ? v : n.kind === "f64" ? n.value : BigInt(n.value);
        }, z.bigint().min(lo).max(hi));
  return exact ? big : big.transform(Number);
}

function float(name: "f32" | "f64", mode: Mode): z.ZodType {
  if (mode === "url") return z.string().transform(guard(rustStr((s: string) => parseRustFloat(s, name))));
  const n = z.preprocess((v) => {
    const parsed = numberOf(v);
    return parsed === undefined ? v : Number(parsed.value);
  }, z.number());
  return name === "f32" ? n.transform(Math.fround) : n;
}

// String types.

function ip(text: string): string {
  const parsed = parseIpAddr(text);
  if (parsed === null) throw new Error("not a valid IP address");
  return parsed;
}

/// The parsers of string-like Rust types (looked up on every parse).
export const stringParsers: Record<"uuid" | "datetime" | "datetimeDb" | "date" | "ip", { parse: (text: string) => unknown }> = {
  uuid: {
    parse: (text) => {
      const parsed = parseUuid(text);
      if (typeof parsed === "string") return parsed;
      throw new Error(`UUID parsing failed: ${describeUuidError(parsed)}`);
    },
  },
  datetime: { parse: parseDateTime },
  datetimeDb: { parse: parseDateTimeDb },
  date: { parse: parseNaiveDate },
  ip: { parse: ip },
};

function checkFormats(def: Def): (string | undefined)[] {
  return [def.format, ...(def.checks ?? []).map((c) => defOf(c as z.ZodType).format)];
}

/// The Rust type zod's own types stand for.
function implicitType(def: Def): SerdeMeta["type"] {
  const f = checkFormats(def);
  switch (def.type) {
    case "string":
      if (f.includes("uuid") || f.includes("guid")) return "uuid";
      if (f.includes("datetime")) return "datetime";
      if (f.includes("date")) return "date";
      return f.includes("ipv4") || f.includes("ipv6") ? "ip" : "string";
    case "number":
      if (f.includes("int32")) return "i32";
      if (f.includes("uint32")) return "u32";
      if (f.includes("float32")) return "f32";
      return f.includes("safeint") ? "i64" : "f64";
    case "bigint":
      return def.format === "uint64" ? "u64" : "i64";
    case "boolean":
      return "bool";
    case "null":
    case "void":
    case "undefined":
      return "unit";
    case "any":
    case "unknown":
      return "value";
    default:
      return undefined;
  }
}

/// A `serde_json::Value`.
/// JSON text gave json.ts's shapes already, so only its keys get sorted.
/// Other input is rebuilt.
const anyValue = (): z.ZodType => z.unknown().transform((v) => (fromText ? sortedValue(v) : toValue(v)));

function typed(t: NonNullable<SerdeMeta["type"]>, exact: boolean, mode: Mode): z.ZodType {
  if (t in RANGE) return int(t as IntName, exact, mode);
  switch (t) {
    case "f32":
    case "f64":
      return float(t, mode);
    case "bool":
      return mode === "url" ? z.string().transform(guard(rustStr(parseRustBool))) : z.boolean();
    case "string":
      return z.string();
    case "char":
      return z.string().refine((s) => [...s].length === 1, "expected a single character");
    case "value":
      return anyValue();
    case "unit":
      return z.null();
    default:
      return z.string().transform(guard((s: string) => stringParsers[t as keyof typeof stringParsers].parse(s)));
  }
}

// Enums.

/// The wire names of a unit-variant enum (`z.enum`, literals, or a union of them), else `undefined`.
function unitNames(schema: z.ZodType): string[] | undefined {
  const u = unwrap(schema);
  const def = defOf(u.core);
  if (def.type === "enum") return Object.values(def.entries ?? {}).map(String);
  if (def.type === "literal") return (def.values ?? []).map(String);
  if (def.type !== "union" || u.meta.untagged === true || u.meta.external === true || u.meta.tag !== undefined || def.discriminator !== undefined) return undefined;
  const all = (def.options ?? []).map(unitNames);
  return all.every((n) => n !== undefined) ? all.flat() : undefined;
}

/// A unit-variant enum: a string, or (from JSON) a one-key map `{"variant": null}`.
function unitEnum(names: string[], other: string | undefined, mode: Mode): z.ZodType {
  const known = new Set(names);
  const check =
    other === undefined
      ? z.string().refine((s) => known.has(s), { error: (i) => unknownVariant(String(i.input), names) })
      : z.string().transform((s) => (known.has(s) ? s : other));
  if (mode === "url") return check;
  return z
    .unknown()
    .transform((v, ctx) => {
      if (typeof v === "string") return v;
      const entries = isMap(v) ? entriesOf(v, mode) : [];
      // serde_json reads the first key as the variant and its value before it looks for the map's end.
      if (entries.length === 0 || (entries.length > 1 && mode !== "text")) return peek(ctx, mode);
      const [[k, val]] = entries as [[string, unknown], ...unknown[]];
      if (other === undefined && !known.has(k)) return issue(ctx, unknownVariant(k, names));
      if (val !== null) return issue(ctx, NOT_UNIT, [k]);
      return entries.length > 1 ? peek(ctx, mode) : k;
    })
    .pipe(check);
}

/// An externally tagged enum: `"Unit"`, `{"Unit": null}` or `{"Variant": value}`. Inside the variant the path
/// names it, as serde_path_to_error's enum segment.
function external(options: z.ZodType[], mode: Mode): z.ZodType {
  const units = new Set<string>();
  const data = new Map<string, z.ZodType>();
  for (const option of options) {
    const names = unitNames(option);
    if (names !== undefined) for (const n of names) units.add(n);
    else for (const [k, s] of Object.entries(defOf(unwrap(option).core).shape ?? {})) data.set(k, s);
  }
  const all = [...units, ...data.keys()];
  const unit = (ctx: z.RefinementCtx, name: string): unknown => {
    if (units.has(name)) return name;
    return data.has(name) ? issue(ctx, "this variant takes data", [name]) : issue(ctx, unknownVariant(name, all));
  };
  if (mode === "url") return z.string().transform((s, ctx) => unit(ctx, s));
  return z.unknown().transform((v, ctx) => {
    if (typeof v === "string") return unit(ctx, v);
    const entries = isMap(v) ? entriesOf(v, mode) : [];
    if (entries.length !== 1) return peek(ctx, mode);
    const [[k, val]] = entries as [[string, unknown]];
    if (units.has(k)) return val === null ? k : issue(ctx, NOT_UNIT, [k]);
    const schema = data.get(k);
    if (schema === undefined) return issue(ctx, unknownVariant(k, all));
    const out = forward(ctx, mode === "value" ? mapOnly(schema, mode) : conv(schema, mode), val, [k]);
    return out === z.NEVER ? out : { [k]: out };
  });
}

/// The tag values a variant object of a tagged enum stands for.
function tagNames(option: z.ZodType, tag: string): string[] {
  const t = defOf(unwrap(option).core).shape?.[tag];
  return t === undefined ? [] : (unitNames(t) ?? []);
}

/// The issue for a tag that names no variant, at `at`.
/// Buffered content also takes a variant's index; another type gets zod's own text.
function unknownTag(ctx: z.RefinementCtx, given: unknown, names: readonly string[], mode: Mode, at: PropertyKey): void {
  if (typeof given === "string") {
    issue(ctx, unknownVariant(given, names), [at]);
    return;
  }
  const n = numberOf(given);
  if (mode === "content" && n?.kind === "u64") issue(ctx, `variant index ${n.value} is out of range; there are ${names.length} variants`, [at]);
  else forward(ctx, z.string(), unbox(given), [at]);
}

/// An internally tagged enum.
/// serde reads the tag and buffers the rest, and the path names the tag's key, or `[0]` in a sequence.
/// The variant's struct, which holds the tag field, then reads the buffer.
function tagged(options: z.ZodType[], tag: string, deny: boolean, mode: Mode): z.ZodType {
  const variants = new Map<string, { read: () => z.ZodType; keys: string[] }>();
  for (const option of options) {
    let built: z.ZodType | undefined;
    const keys = Object.keys(defOf(unwrap(option).core).shape ?? {});
    // `deny_unknown_fields` on the enum applies to struct variants; a variant of only the tag is a unit variant.
    const strict = deny && keys.length > 1;
    const read = (): z.ZodType =>
      (built ??= strict ? struct(defOf(unwrap(option).core), { ...unwrap(option).meta, denyUnknownFields: true }, "content", tag) : conv(option, "content"));
    for (const name of tagNames(option, tag)) variants.set(name, { read, keys });
  }
  const names = [...variants.keys()];
  const variantOf = (ctx: z.RefinementCtx, given: unknown, at: PropertyKey): [string, { read: () => z.ZodType; keys: string[] }] | undefined => {
    // From buffered content serde also takes the variant's index.
    const name = mode === "content" && typeof given === "number" && Number.isSafeInteger(given) ? names[given] : given;
    const variant = typeof name === "string" ? variants.get(name) : undefined;
    if (variant === undefined) {
      unknownTag(ctx, given, names, mode, at);
      return undefined;
    }
    return [name as string, variant];
  };
  return z.unknown().transform((v, ctx) => {
    if (Array.isArray(v)) {
      // The tag first, then the variant's other fields in order.
      if (v.length === 0) return issue(ctx, missingField(tag));
      const found = variantOf(ctx, v[0], 0);
      if (found === undefined) return z.NEVER;
      const [name, variant] = found;
      // A unit variant reads nothing from the sequence, and serde's content deserializer refuses what is left.
      if (variant.keys.length <= 1) return v.length === 1 ? { [tag]: name } : issue(ctx, `expected no elements after the tag, got ${v.length - 1}`);
      const rest = v.slice(1);
      rest.splice(Math.min(variant.keys.indexOf(tag), rest.length), 0, name);
      return buffered(ctx, variant.read(), rest);
    }
    if (!isMap(v)) return forward(ctx, OBJECT, unbox(v));
    // The tag where it stands among the members, then the rest buffered.
    // A second tag is a repeated field.
    let found: [string, { read: () => z.ZodType; keys: string[] }] | undefined;
    for (const [k, x] of entriesOf(v, mode)) {
      if (k !== tag) continue;
      if (found !== undefined) return issue(ctx, duplicateField(tag));
      found = variantOf(ctx, x, tag);
      if (found === undefined) return z.NEVER;
    }
    if (found === undefined) return issue(ctx, missingField(tag));
    const [name, variant] = found;
    return buffered(ctx, variant.read(), name === v[tag] ? v : entriesObject(entriesOf(v, mode).map(([k, x]) => [k, k === tag ? name : x])));
  });
}

/// An adjacently tagged enum, `{"t": "Variant", "c": value}`, read as serde_derive does.
/// Content after the tag is read in place, and its path names the content key.
/// Content before the tag is buffered.
function adjacent(options: z.ZodType[], tag: string, content: string, deny: boolean, mode: Mode): z.ZodType {
  const variants = new Map<string, z.ZodType | null>();
  for (const option of options) {
    const c = defOf(unwrap(option).core).shape?.[content];
    for (const name of tagNames(option, tag)) variants.set(name, c ?? null);
  }
  const inner = mode === "url" ? "content" : mode;
  const tagSchema = unitEnum([...variants.keys()], undefined, inner);
  /// The variant `name` with its content (`at`: its path, or `null` when the content was buffered).
  const variant = (ctx: z.RefinementCtx, name: string, has: boolean, value: unknown, at: PropertyKey | null): unknown => {
    const schema = variants.get(name) ?? null;
    if (schema === null) {
      if (!has || value === null) return { [tag]: name };
      return issue(ctx, NOT_UNIT, at === null ? [] : [at]);
    }
    if (!has) return isOption(schema) ? { [tag]: name } : issue(ctx, missingField(content));
    const read = mapOnly(schema, at === null ? "content" : inner);
    const out = at === null ? buffered(ctx, read, value) : forward(ctx, read, value, [at]);
    if (out === z.NEVER) return out;
    return out === undefined ? { [tag]: name } : { [tag]: name, [content]: out };
  };
  return z.unknown().transform((v, ctx) => {
    if (Array.isArray(v)) {
      // `[tag, content]`.
      if (v.length === 0) return issue(ctx, elements(2, 0));
      const name = forward(ctx, tagSchema, v[0], [0]);
      if (name === z.NEVER) return name;
      if (v.length < 2) return issue(ctx, elements(2, 1));
      const out = variant(ctx, name as string, true, v[1], 1);
      return out !== z.NEVER && v.length > 2 ? trailing(ctx, mode, 2, v.length) : out;
    }
    if (!isMap(v)) return forward(ctx, OBJECT, unbox(v));
    const entries = entriesOf(v, mode);
    let i = 0;
    // The next member that is the tag or the content; another one is skipped, or refused under deny_unknown_fields.
    const next = (): [string, unknown] | undefined | typeof z.NEVER => {
      while (i < entries.length) {
        const entry = entries[i++] as [string, unknown];
        if (entry[0] === tag || entry[0] === content) return entry;
        if (deny) return issue(ctx, unknownField(entry[0], [tag, content]), [entry[0]]);
      }
      return undefined;
    };
    const rest = (out: unknown): unknown => {
      const more = next();
      if (more === z.NEVER) return more;
      return more === undefined ? out : issue(ctx, duplicateField(more[0]));
    };
    const first = next();
    if (first === z.NEVER) return first;
    if (first === undefined) return issue(ctx, missingField(tag));
    if (first[0] === tag) {
      const name = forward(ctx, tagSchema, first[1], [tag]);
      if (name === z.NEVER) return name;
      const second = next();
      if (second === z.NEVER) return second;
      if (second === undefined) return variant(ctx, name as string, false, undefined, content);
      if (second[0] === tag) return issue(ctx, duplicateField(tag));
      const out = variant(ctx, name as string, true, second[1], content);
      return out === z.NEVER ? out : rest(out);
    }
    const second = next();
    if (second === z.NEVER) return second;
    if (second === undefined) return issue(ctx, missingField(tag));
    if (second[0] === content) return issue(ctx, duplicateField(content));
    const name = forward(ctx, tagSchema, second[1], [tag]);
    if (name === z.NEVER) return name;
    const out = variant(ctx, name as string, true, first[1], null);
    return out === z.NEVER ? out : rest(out);
  });
}

function union(def: Def, meta: SerdeMeta, mode: Mode): z.ZodType {
  const options = def.options ?? [];
  if (meta.external === true) return external(options, mode);
  const tag = meta.tag ?? (meta.untagged === true ? undefined : def.discriminator);
  if (tag !== undefined && meta.content !== undefined) return adjacent(options, tag, meta.content, meta.denyUnknownFields === true, mode);
  // Tagged and untagged enums read serde's buffered content (no `FromStr` for query values).
  if (tag !== undefined) return tagged(options, tag, meta.denyUnknownFields === true, mode);
  const names = options.map(unitNames);
  if (meta.untagged !== true && names.every((n) => n !== undefined)) return unitEnum(names.flat(), meta.other, mode);
  const untagged = z.union(options.map((o) => mapOnly(o, "content")) as [z.ZodType, ...z.ZodType[]]);
  return z.unknown().transform((v, ctx) => buffered(ctx, untagged, v));
}

// Structs and maps.

/// Non-enumerable on the object built from query pairs: the pairs themselves, in order.
export const PAIRS = Symbol("pairs");

function put(out: Record<string, unknown>, key: string, value: unknown): void {
  if (value === undefined) return;
  if (key === "__proto__") Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  else out[key] = value;
}

interface Field {
  key: string;
  schema: z.ZodType;
  flatten: boolean;
  /// What a missing field reads as: a value (`undefined` = `None`), or an issue.
  missing: (ctx: z.RefinementCtx) => unknown;
  /// A default fills a missing element of the sequence form (an `Option` without one does not).
  defaulted: boolean;
}

function fieldOf(key: string, schema: z.ZodType, containerDefault: boolean): Field {
  const u = unwrap(schema);
  const option = isOption(schema);
  const zodDefault = u.zodDefault;
  let missing: Field["missing"];
  const defaulted = zodDefault !== undefined || u.fieldDefault || containerDefault;
  if (zodDefault !== undefined) missing = () => zodDefault.parse(undefined);
  else if (u.fieldDefault || (containerDefault && !option)) missing = () => rustDefault(schema);
  // A `deserialize_with` hook on an Option (an outer stage) without a default: missing is an error.
  else if (option && u.outs.length === 0) missing = () => undefined;
  else missing = (ctx) => issue(ctx, missingField(key));
  return { key, schema, flatten: u.meta.flatten === true, missing, defaulted };
}

/// The keys a flattened field takes from the rest.
/// A struct takes its fields, and an adjacently tagged enum its tag and content.
/// `undefined` means it reads them all and leaves them for the next one, as maps and enums do.
function consumed(schema: z.ZodType): string[] | undefined {
  const u = unwrap(schema);
  const def = defOf(u.core);
  if (def.type === "lazy") return consumed(lazyInner(u.core));
  if (def.type === "object" && !Object.values(def.shape ?? {}).some((s) => unwrap(s).meta.flatten === true)) return Object.keys(def.shape ?? {});
  if (def.type === "union" && u.meta.tag !== undefined && u.meta.content !== undefined) return [u.meta.tag, u.meta.content];
  return undefined;
}

/// zod's refusal of a struct given something that is no map.
const OBJECT = z.object({});

/// A struct as serde_derive reads it, member by member in input order.
/// A field's error is at its key, and so is an unknown field under `deny_unknown_fields`.
/// A repeated field is refused where it repeats.
/// Then come the missing fields in declaration order, the flattened fields over the buffered rest, and the leftovers.
/// `skip` is a tag field the Rust struct does not hold, as in an internally tagged variant.
function struct(def: Def, meta: SerdeMeta, mode: Mode, skip?: string): z.ZodType {
  const strict = def.catchall !== undefined && defOf(def.catchall).type === "never";
  const deny = meta.denyUnknownFields ?? strict;
  const containerDefault = meta.default === true || meta.containerDefault === true;
  const fields = Object.entries(def.shape ?? {}).map(([key, schema]) => fieldOf(key, schema, containerDefault));
  const own = fields.filter((f) => !f.flatten);
  const flat = fields.filter((f) => f.flatten);
  const reads = new Map(own.map((f) => [f.key, conv(f.schema, mode)]));
  const names = own.map((f) => f.key).filter((k) => k !== skip);
  /// The missing fields, then the flattened ones over `rest` (the members no field took), then the leftovers.
  const finish = (values: Map<string, unknown>, rest: [string, unknown][], ctx: z.RefinementCtx): unknown => {
    const out: Record<string, unknown> = {};
    for (const f of own) {
      const value = values.has(f.key) ? values.get(f.key) : f.missing(ctx);
      if (value === z.NEVER) return z.NEVER;
      put(out, f.key, value);
    }
    if (flat.length === 0) return out;
    let left = rest;
    for (const f of flat) {
      const taken = consumed(f.schema);
      const sub = entriesObject(taken === undefined ? left : left.filter(([k]) => taken.includes(k)));
      if (taken !== undefined) left = left.filter(([k]) => !taken.includes(k));
      const schema = conv(f.schema, "content");
      // A flattened `Option<T>` is `None` when `T` does not fit.
      const value = isOption(f.schema) ? schema.safeParse(sub).data : buffered(ctx, schema, sub);
      if (value === z.NEVER) return z.NEVER;
      put(out, f.key, value);
    }
    const unknown = left[0];
    return deny && unknown !== undefined ? issue(ctx, unknownField(unknown[0], [])) : out;
  };
  /// serde_derive's `visit_map`.
  const fromMap = (v: Record<string, unknown>, ctx: z.RefinementCtx): unknown => {
    const values = new Map<string, unknown>();
    const rest: [string, unknown][] = [];
    for (const [k, x] of entriesOf(v, mode)) {
      const read = reads.get(k);
      if (read === undefined) {
        if (flat.length > 0) rest.push([k, x]);
        else if (deny) return issue(ctx, unknownField(k, names), [k]);
        continue;
      }
      if (values.has(k)) return issue(ctx, duplicateField(k));
      const out = x === undefined ? undefined : forward(ctx, read, x, [k]);
      if (out === z.NEVER) return out;
      values.set(k, out);
    }
    return finish(values, rest, ctx);
  };
  if (mode === "url") return z.unknown().transform((v, ctx) => (isMap(v) ? fromMap(v, ctx) : forward(ctx, OBJECT, v)));
  /// serde_derive's `visit_seq`: the fields in declaration order from a sequence (the path names the index).
  const fromSeq = (v: unknown[], ctx: z.RefinementCtx): unknown => {
    const values = new Map<string, unknown>();
    for (const [i, f] of own.entries()) {
      if (i >= v.length) {
        if (!f.defaulted) return issue(ctx, elements(own.length, i));
        continue;
      }
      const out = forward(ctx, reads.get(f.key) as z.ZodType, v[i], [i]);
      if (out === z.NEVER) return out;
      values.set(f.key, out);
    }
    if (v.length > own.length) return trailing(ctx, mode, own.length, v.length);
    return finish(values, [], ctx);
  };
  // A struct with a flattened field reads only from a map (serde_derive's `deserialize_map`).
  return z.unknown().transform((v, ctx) => {
    if (Array.isArray(v) && flat.length === 0) return fromSeq(v, ctx);
    return isMap(v) ? fromMap(v, ctx) : forward(ctx, OBJECT, unbox(v));
  });
}

/// A struct variant of an untagged or adjacently tagged enum, or of an externally tagged one read from a `Value`.
/// serde_derive gives it no `visit_seq`, so it reads only from a map.
function mapOnly(schema: z.ZodType, mode: Mode): z.ZodType {
  const u = unwrap(schema);
  const read = conv(schema, mode);
  if (defOf(u.core).type !== "object") return read;
  return z.unknown().transform((v, ctx) => forward(ctx, Array.isArray(v) ? OBJECT : read, v));
}

/// Elements after a sequence's own.
/// In a body serde_json refused them as trailing characters, a syntax error (400); elsewhere it is a data error.
function trailing(ctx: z.RefinementCtx, mode: Mode, want: number, got: number): never {
  return mode === "text" ? issue(ctx, elements(want, got), [], { status: 400 }) : issue(ctx, elements(want, got));
}

/// zod's refusals of a map or a tuple given something else.
const RECORD = z.record(z.string(), z.unknown());
const TUPLE = z.tuple([]);

/// A map, entry by entry in input order: a key's or a value's error at its key; a repeated key keeps its last value.
function map(def: Def, mode: Mode): z.ZodType {
  const keyDef = def.keyType === undefined ? undefined : defOf(def.keyType);
  // String keys are text; other key types are read from it (serde_json's map keys, Rust's `FromStr`).
  const textKey = keyDef === undefined || (keyDef.type === "string" && implicitType(keyDef) === "string" && unwrap(def.keyType as z.ZodType).meta.type === undefined);
  const key = textKey ? undefined : conv(def.keyType as z.ZodType, "url");
  const keyType = keyDef === undefined ? undefined : (unwrap(def.keyType as z.ZodType).meta.type ?? implicitType(keyDef));
  // serde_json reads a number key with its number grammar, from JSON text and from a `Value`.
  const numeric = (mode === "text" || mode === "value") && keyType !== undefined && (keyType in RANGE || keyType === "f32" || keyType === "f64");
  const value = conv(def.valueType ?? z.unknown(), mode);
  return z.unknown().transform((input, ctx) => {
    const v = mode === "url" ? input : unbox(input);
    if (!isMap(v)) return forward(ctx, RECORD, v);
    const out = new Map<string, unknown>();
    for (const [k, x] of entriesOf(v, mode)) {
      const { number, error } = numeric ? numberKey(k) : { number: k, error: undefined };
      const name = key === undefined ? k : number === "" ? undefined : forward(ctx, key, number, [number]);
      if (name === z.NEVER) return name;
      if (error !== undefined) return issue(ctx, error, number === "" ? [] : [number], { status: 400 });
      const item = forward(ctx, value, x, [k]);
      if (item === z.NEVER) return item;
      out.set(String(name), item);
    }
    return sortedObject(out);
  });
}

/// The JSON number at the start of a map key read as a number.
/// The error is serde_json's syntax error (400) when the key is not exactly one number.
function numberKey(key: string): { number: string; error: string | undefined } {
  const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(key)?.[0] ?? "";
  const rest = key.slice(number.length);
  if (rest === "" && number !== "") return { number, error: undefined };
  if (!/^[-\d]/.test(key)) return { number: "", error: "expected key to be a number in quotes" };
  if (number === "" || /^[\d.eE+-]/.test(rest)) return { number: "", error: "invalid number" };
  return { number, error: 'expected `"`' };
}

/// A tuple, element by element: fewer elements are `invalid length`, more are trailing.
function tuple(items: z.ZodType[], mode: Mode): z.ZodType {
  return z.unknown().transform((v, ctx) => {
    if (!Array.isArray(v)) return forward(ctx, TUPLE, unbox(v));
    const out: unknown[] = [];
    for (const [i, item] of items.entries()) {
      if (i >= v.length) return issue(ctx, elements(items.length, v.length));
      const x = forward(ctx, item, v[i], [i]);
      if (x === z.NEVER) return x;
      out.push(x);
    }
    return v.length > items.length ? trailing(ctx, mode, items.length, v.length) : out;
  });
}

/// `z.json()`: a lazy union of exactly the JSON shapes.
function isJsonShapes(schema: z.ZodType): boolean {
  const def = defOf(schema);
  const types = (def.options ?? []).map((o) => defOf(o).type).toSorted();
  return def.type === "union" && types.join() === "array,boolean,null,number,record,string";
}

// The converter.

/// The core type, for a present, non-null value.
function core(node: z.ZodType, meta: SerdeMeta, mode: Mode): z.ZodType {
  if (meta.custom !== undefined) return anyValue().transform(guard(meta.custom));
  if (meta.parse !== undefined) return z.string().transform(guard(meta.parse));
  const def = defOf(node);
  const t = meta.type ?? implicitType(def);
  if (t !== undefined) return typed(t, def.type === "bigint", mode);
  switch (def.type) {
    case "enum":
    case "literal":
      return unitEnum(unitNames(node) ?? [], meta.other, mode);
    case "array": {
      const array = z.array(conv(def.element ?? z.unknown(), mode));
      // `Query<Vec<(String, String)>>`: the pairs in order.
      return mode === "url" ? z.preprocess((v) => (v as { [PAIRS]?: unknown } | null)?.[PAIRS] ?? v, array) : array;
    }
    case "tuple":
      return tuple((def.items ?? []).map((item) => conv(item, mode)), mode);
    case "record":
    case "map":
      return map(def, mode);
    case "object":
      return struct(def, meta, mode);
    case "union":
      return union(def, meta, mode);
    case "lazy": {
      const inner = lazyInner(node);
      return isJsonShapes(inner) ? anyValue() : conv(inner, mode);
    }
    case "transform":
      return anyValue().transform(guard(def.transform as (v: unknown, ctx: z.RefinementCtx) => unknown));
    default:
      return anyValue();
  }
}

/// A pipe stage: a transform runs (a throw is an issue); another schema validates as zod does.
function stage(schema: z.ZodType, out: z.ZodType): z.ZodType {
  const def = defOf(out);
  return def.type === "transform" ? schema.transform(guard(def.transform as (v: unknown, ctx: z.RefinementCtx) => unknown)) : schema.pipe(out);
}

function build(schema: z.ZodType, mode: Mode): z.ZodType {
  const u = unwrap(schema);
  let s = u.core === schema || u.reshaped ? core(u.core, u.meta, mode) : conv(u.core, mode);
  for (const out of u.innerOuts) s = stage(s, out);
  if (u.meta.check !== undefined) s = s.transform(guard(u.meta.check));
  if (u.option && mode !== "url") {
    s = s.nullable();
    // `None` is `undefined`; a double option keeps `null`; a `deserialize_with` hook gets `null`.
    if (u.outs.length === 0 && u.meta.doubleOption !== true) s = s.transform((v) => (v === null ? undefined : v));
  }
  for (const out of u.outs) s = stage(s, out);
  return s;
}

const memos: Record<Mode, WeakMap<z.ZodType, z.ZodType>> = { text: new WeakMap(), value: new WeakMap(), content: new WeakMap(), url: new WeakMap() };

/// `input` read as `schema`'s Rust type from `mode` input: zod's result.
/// Whether serde_json reads every container on `path` member by member, so an error there comes before anything
/// later in the text. Structs without a tag, `untagged`, flatten or hooks, sequences, tuples and maps qualify;
/// enums and flattened structs buffer the whole value first. The node at the end of `path` may be any type.
/// It must not buffer when it is still `open`.
export function readsInOrder(schema: z.ZodType, path: readonly (string | number)[], open = true): boolean {
  let node: z.ZodType | undefined = schema;
  for (const segment of path) {
    if (node === undefined) return true;
    let u = unwrap(node);
    while (defOf(u.core).type === "lazy") u = unwrap(lazyInner(u.core));
    const meta = u.meta;
    if (meta.custom !== undefined || meta.parse !== undefined || meta.type !== undefined) return false;
    const def = defOf(u.core);
    switch (def.type) {
      case "object": {
        if (buffers(u.core) || meta.tag !== undefined || meta.untagged === true || meta.content !== undefined) return false;
        node = typeof segment === "string" ? (def.shape?.[segment] ?? def.catchall) : undefined;
        break;
      }
      case "array":
        node = def.element;
        break;
      case "tuple":
        node = typeof segment === "number" ? def.items?.[segment] : undefined;
        break;
      case "record":
      case "map":
        node = def.valueType;
        break;
      default:
        return false;
    }
  }
  return node === undefined || !open || !buffers(node);
}

/// Whether serde reads `schema`'s whole value before it checks it: an enum, or a struct with a flattened field.
function buffers(schema: z.ZodType): boolean {
  let u = unwrap(schema);
  while (defOf(u.core).type === "lazy") u = unwrap(lazyInner(u.core));
  const def = defOf(u.core);
  if (def.type === "union") return true;
  if (def.type !== "object") return false;
  const meta = u.meta;
  if (meta.tag !== undefined || meta.untagged === true || meta.content !== undefined) return true;
  return Object.values(def.shape ?? {}).some((field) => unwrap(field).meta.flatten === true);
}

export function decodeAs(schema: z.ZodType, mode: Mode, input: unknown): z.ZodSafeParseResult<unknown> {
  const outer = fromText;
  fromText = mode === "text";
  try {
    return conv(schema, mode).safeParse(input);
  } finally {
    fromText = outer;
  }
}

/// The zod schema that decodes `schema`'s Rust type from `mode` input (built once; recursion through `z.lazy`).
export function conv(schema: z.ZodType, mode: Mode): z.ZodType {
  const memo = memos[mode];
  const hit = memo.get(schema);
  if (hit !== undefined) return hit;
  let built: z.ZodType | undefined;
  memo.set(
    schema,
    z.lazy(() => built as z.ZodType),
  );
  built = build(schema, mode);
  memo.set(schema, built);
  return built;
}
