//! The Rust type behind a zod schema, as serde sees it (see index.ts for the mapping).

import type { z } from "zod";

/// Rust integer types (`usize`/`isize` are 64-bit, with their own names in texts).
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
  /// The struct or enum name in texts (`expected struct NewTask`).
  name?: string;
  /// `#[serde(default)]`. On a wrapper around a field's type (`serde(T.nullish(), { default: true })`) or on a
  /// non-struct type: the field's own default (missing = the type's `Default`). On a `z.object` itself
  /// (`serde(z.object({...}), { default: true })`): the struct's container default only (its own missing fields
  /// take their defaults); a field of that struct type is still required.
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
  /// The visitor's `expecting` text, for string types with their own parser.
  expecting?: string;
  /// A string type's parser: the value, or throw `SerdeError.custom(text)`.
  parse?: (text: string) => unknown;
  /// A field with its own `Deserialize`: gets the `serde_json::Value`, returns the value or throws
  /// `SerdeError.custom(text)`.
  custom?: (value: unknown) => unknown;
  /// `#[serde(deserialize_with)]` that reads the type, then checks the value: return it (or a replacement) or
  /// throw `SerdeError.custom(text)`. Unlike a zod `.transform` (which runs inside the visitor, as a type's own
  /// `visit_str` would), the error is placed where serde_json places an error a field's `Deserialize` returned:
  /// at the end of the enclosing object or array. Runs on present values only.
  check?: (value: unknown) => unknown;
}

/// A struct field.
export interface Field {
  /// Key in the output (the zod shape key, which is the wire name).
  key: string;
  type: SerdeType;
  /// Missing: an error, `None` (Option), or a default.
  missing: "error" | "none" | "default";
  /// The default when `missing` is `default`.
  fallback: () => unknown;
  flatten: boolean;
  /// Output for `None`: `undefined`, or `null` for a double option's explicit null.
  nullOut: null | undefined;
}

/// A variant of an internally or adjacently tagged, or externally tagged enum.
export interface Variant {
  name: string;
  /// The Rust variant name (`struct variant E::Name` texts): the option's `name`, else the wire name in PascalCase.
  ident: string;
  /// `null` for a unit variant.
  type: SerdeType | null;
  /// Newtype variant (externally tagged `{ "V": value }` with a non-struct value).
  newtype: boolean;
}

interface Common {
  /// zod transforms after deserializing.
  out?: (value: unknown) => unknown;
  /// `SerdeMeta.check`: runs after the value was read, outside its visitor.
  after?: (value: unknown) => unknown;
}

/// The Rust type of a schema.
export type SerdeType = Common &
  (
    | { kind: "value" }
    | { kind: "unit" }
    | { kind: "bool" }
    | { kind: "int"; name: IntName; bigint: boolean }
    | { kind: "float"; name: "f32" | "f64" }
    | { kind: "string" }
    | { kind: "char" }
    | { kind: "str"; expecting: string; parse: (text: string) => unknown }
    | { kind: "option"; inner: SerdeType; nullOut: null | undefined }
    | { kind: "seq"; inner: SerdeType }
    | { kind: "tuple"; items: SerdeType[] }
    | { kind: "map"; key: SerdeType | undefined; value: SerdeType }
    | { kind: "struct"; name: string; fields: Field[]; deny: boolean; flatten: boolean; containerDefault: boolean }
    | { kind: "enum"; name: string; variants: string[]; other?: number | undefined }
    | { kind: "external"; name: string; variants: Variant[] }
    | { kind: "tagged"; name: string; tag: string; variants: Variant[] }
    | { kind: "adjacent"; name: string; tag: string; content: string; variants: Variant[]; deny: boolean }
    | { kind: "untagged"; name: string; variants: SerdeType[] }
    | { kind: "custom"; fn: (value: unknown) => unknown }
  );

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
  getter?: () => z.ZodType;
}

/// `schema._zod.def`.
export function defOf(schema: z.ZodType): Def {
  return (Reflect.get(schema, "_zod") as { def: Def }).def;
}

function checkDef(check: unknown): { check?: string; format?: string } {
  return (Reflect.get(check as object, "_zod") as { def: { check?: string; format?: string } }).def;
}

/// The `serde` meta of one schema node.
export function metaOf(schema: z.ZodType): SerdeMeta {
  const meta = (schema as unknown as { meta(): { serde?: SerdeMeta } | undefined }).meta();
  return meta?.serde ?? {};
}

const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "readonly", "catch", "nonoptional", "pipe"]);

/// What the wrappers around a field's type say: Option-ness, default, merged meta.
interface Unwrapped {
  core: z.ZodType;
  meta: SerdeMeta;
  option: boolean;
  zodDefault: z.ZodType | undefined;
  /// Pipe stages outside every `optional`/`nullable` wrapper: they see `None` too, as zod runs them.
  outs: ((value: unknown) => unknown)[];
  /// Pipe stages inside an `optional`/`nullable` wrapper: they run only on a present, non-null value.
  innerOuts: ((value: unknown) => unknown)[];
  /// `default: true` on a wrapper node (field level).
  wrapperDefault: boolean;
  /// `default: true` on the core node itself.
  coreDefault: boolean;
  /// Whether a wrapper's meta changes the core type (a name, a tag, a parser, ...).
  wrapperShapesCore: boolean;
}

/// Meta keys that change the type of the core node (the rest are about the field or the Option around it).
const CORE_KEYS: (keyof SerdeMeta)[] = [
  "type",
  "name",
  "containerDefault",
  "other",
  "denyUnknownFields",
  "tag",
  "content",
  "untagged",
  "external",
  "expecting",
  "parse",
  "custom",
];

function unwrap(schema: z.ZodType): Unwrapped {
  const result: Unwrapped = {
    core: schema,
    meta: {},
    option: false,
    zodDefault: undefined,
    outs: [],
    innerOuts: [],
    wrapperDefault: false,
    coreDefault: false,
    wrapperShapesCore: false,
  };
  let node = schema;
  const metas: SerdeMeta[] = [];
  for (;;) {
    metas.push(metaOf(node));
    const def = defOf(node);
    if (!WRAPPERS.has(def.type)) break;
    if (def.type === "optional" || def.type === "nullable") result.option = true;
    if ((def.type === "default" || def.type === "prefault") && result.zodDefault === undefined) result.zodDefault = node;
    if (def.type === "pipe") {
      const out = def.out;
      if (out !== undefined) (result.option ? result.innerOuts : result.outs).unshift(pipeOut(out));
      if (def.in === undefined) break;
      node = def.in;
      continue;
    }
    if (def.innerType === undefined) break;
    node = def.innerType;
  }
  result.core = node;
  // Outer metas win.
  result.meta = Object.assign({}, ...metas.toReversed());
  result.coreDefault = metas.at(-1)?.default === true;
  result.wrapperDefault = metas.slice(0, -1).some((m) => m.default === true);
  result.wrapperShapesCore = metas.slice(0, -1).some((m) => CORE_KEYS.some((k) => m[k] !== undefined));
  return result;
}

/// A zod pipe's output stage: a transform runs; another schema validates (its issue becomes a serde error).
function pipeOut(out: z.ZodType): (value: unknown) => unknown {
  return (value) => {
    const parsed = out.safeParse(value);
    if (parsed.success) return parsed.data;
    throw new CustomOut(parsed.error.issues[0]?.message ?? "invalid value");
  };
}

/// Thrown by a pipe stage; the deserializer turns it into `Error::custom`.
export class CustomOut extends Error {}

const cache = new WeakMap<object, SerdeType>();

/// The serde type of `schema`. A recursive occurrence met while the type is built (through `z.lazy`, a getter in
/// the shape, or a wrapper around either) gets a placeholder that is filled in once the type is known.
export function serdeTypeOf(schema: z.ZodType): SerdeType {
  const cached = cache.get(schema);
  if (cached !== undefined) return cached;
  const placeholder = { kind: "value" } as SerdeType;
  pending.set(placeholder, []);
  cache.set(schema, placeholder);
  const type = buildType(schema);
  const waits = pending.get(type);
  if (waits !== undefined) {
    // Built from a type that is itself still under construction: filled in with it.
    waits.push((t) => fill(placeholder, t));
    return placeholder;
  }
  fill(placeholder, type);
  cache.set(schema, type);
  return type;
}

/// Types under construction, with what to do once each is complete.
const pending = new WeakMap<SerdeType, ((type: SerdeType) => void)[]>();

function fill(placeholder: SerdeType, type: SerdeType): void {
  if (placeholder !== type) Object.assign(placeholder, type);
  const waits = pending.get(placeholder);
  pending.delete(placeholder);
  for (const wait of waits ?? []) wait(placeholder);
}

/// Runs `f` on `type` now, or once it is complete when it is still under construction (a recursive type met
/// while it is built: its kind or its fields are not known yet).
function whenComplete(type: SerdeType, f: (type: SerdeType) => void): void {
  const waits = pending.get(type);
  if (waits === undefined) f(type);
  else waits.push(f);
}

/// `f(type)`, or, while `type` is under construction, a placeholder filled with `f(type)` once it is complete.
function derive(type: SerdeType, f: (type: SerdeType) => SerdeType): SerdeType {
  const waits = pending.get(type);
  if (waits === undefined) return f(type);
  const derived = { kind: "value" } as SerdeType;
  pending.set(derived, []);
  waits.push((t) => fill(derived, f(t)));
  return derived;
}

function buildType(schema: z.ZodType): SerdeType {
  const u = unwrap(schema);
  // A field-level `default` on a wrapper is not the struct's container default. The core node's own type is
  // shared (and may be under construction, for a recursive type) unless a wrapper's meta reshapes it.
  const shared = u.core !== schema && !u.wrapperShapesCore ? cache.get(u.core) : undefined;
  let type = shared ?? coreType(u.core, { ...u.meta, default: u.coreDefault }, schema, !u.wrapperShapesCore);
  const check = u.meta.check;
  if (check !== undefined) type = derive(type, (t) => ({ ...t, after: check }));
  const isOption = u.option || u.meta.doubleOption === true;
  if (u.innerOuts.length > 0) {
    const outs = u.innerOuts;
    type = derive(type, (t) => withOuts(t, outs));
  }
  if (isOption) {
    const nullOut = u.meta.doubleOption === true ? null : undefined;
    type = derive(type, (t) => (t.kind === "option" ? t : { kind: "option", inner: t, nullOut }));
  }
  if (u.outs.length > 0) {
    const outs = u.outs;
    type = derive(type, (t) => withOuts(t, outs));
  }
  return type;
}

/// `type` with `outs` run after its own output stage.
function withOuts(type: SerdeType, outs: ((value: unknown) => unknown)[]): SerdeType {
  const own = type.out;
  return { ...type, out: (v) => outs.reduce((acc, f) => f(acc), own === undefined ? v : own(v)) };
}

/// A map's key type: `undefined` for `String` (read as text), else the type (integer keys are read from their
/// text, as serde_json's `MapKey` does).
function mapKeyType(type: SerdeType): SerdeType | undefined {
  return type.kind === "string" && type.out === undefined ? undefined : type;
}

const INTS = new Set(["u8", "u16", "u32", "u64", "usize", "i8", "i16", "i32", "i64", "isize"]);

function coreType(schema: z.ZodType, meta: SerdeMeta, outer: z.ZodType, pure: boolean): SerdeType {
  if (meta.custom !== undefined) return { kind: "custom", fn: meta.custom };
  if (meta.parse !== undefined) return { kind: "str", expecting: meta.expecting ?? "a string", parse: meta.parse };
  const def = defOf(schema);
  const named = namedType(meta, def);
  if (named !== undefined) return named;
  const name = meta.name ?? "Body";
  switch (def.type) {
    case "string":
      return stringType(def, meta);
    case "number": {
      const formats = [def.format, ...(def.checks ?? []).map((c) => checkDef(c).format)];
      if (formats.includes("int32")) return { kind: "int", name: "i32", bigint: false };
      if (formats.includes("uint32")) return { kind: "int", name: "u32", bigint: false };
      if (formats.includes("float32")) return { kind: "float", name: "f32" };
      if (formats.includes("safeint")) return { kind: "int", name: "i64", bigint: false };
      return { kind: "float", name: "f64" };
    }
    case "bigint":
      return { kind: "int", name: def.format === "uint64" ? "u64" : "i64", bigint: true };
    case "boolean":
      return { kind: "bool" };
    case "null":
    case "void":
    case "undefined":
      return { kind: "unit" };
    case "any":
    case "unknown":
      return { kind: "value" };
    case "enum":
      return unitEnum(name, Object.values(def.entries ?? {}).map(String), meta);
    case "literal":
      return unitEnum(name, (def.values ?? []).map(String), meta);
    case "array":
      return { kind: "seq", inner: def.element === undefined ? { kind: "value" } : serdeTypeOf(def.element) };
    case "tuple":
      return { kind: "tuple", items: (def.items ?? []).map((item) => serdeTypeOf(item)) };
    case "record":
    case "map":
      return {
        kind: "map",
        key: def.keyType === undefined ? undefined : mapKeyType(serdeTypeOf(def.keyType)),
        value: def.valueType === undefined ? { kind: "value" } : serdeTypeOf(def.valueType),
      };
    case "object":
      return structType(schema, def, name, meta, outer, pure);
    case "union":
      return unionType(def, name, meta);
    case "lazy":
      return lazyType(def);
    default:
      return { kind: "value" };
  }
}

function unitEnum(name: string, variants: string[], meta: SerdeMeta): SerdeType {
  const other = meta.other === undefined ? -1 : variants.indexOf(meta.other);
  return { kind: "enum", name, variants, other: other < 0 ? undefined : other };
}

function namedType(meta: SerdeMeta, def: Def): SerdeType | undefined {
  const t = meta.type;
  if (t === undefined) return undefined;
  if (INTS.has(t)) return { kind: "int", name: t as IntName, bigint: def.type === "bigint" };
  switch (t) {
    case "f32":
    case "f64":
      return { kind: "float", name: t };
    case "bool":
      return { kind: "bool" };
    case "string":
      return { kind: "string" };
    case "char":
      return { kind: "char" };
    case "value":
      return { kind: "value" };
    case "unit":
      return { kind: "unit" };
    case "uuid":
    case "datetime":
    case "datetimeDb":
    case "date":
    case "ip":
      return stringLike(t, meta);
    default:
      return undefined;
  }
}

/// Parsers of string-like Rust types, set by de.ts (kept apart so this file has no runtime imports).
export const stringParsers: Record<StringLike, { expecting: string; parse: (s: string) => unknown }> = {
  uuid: { expecting: "a formatted UUID string", parse: (s) => s },
  datetime: { expecting: "an RFC 3339 formatted date and time string", parse: (s) => s },
  datetimeDb: { expecting: "an RFC 3339 formatted date and time string", parse: (s) => s },
  date: { expecting: "a formatted date string", parse: (s) => s },
  ip: { expecting: "IP address", parse: (s) => s },
};

type StringLike = "uuid" | "datetime" | "datetimeDb" | "date" | "ip";

function stringLike(t: StringLike, meta: SerdeMeta): SerdeType {
  const p = stringParsers[t];
  return { kind: "str", expecting: meta.expecting ?? p.expecting, parse: (s) => stringParsers[t].parse(s) };
}

function stringType(def: Def, meta: SerdeMeta): SerdeType {
  const formats = [def.format, ...(def.checks ?? []).map((c) => checkDef(c).format)];
  if (formats.includes("uuid") || formats.includes("guid")) return stringLike("uuid", meta);
  if (formats.includes("datetime")) return stringLike("datetime", meta);
  if (formats.includes("date")) return stringLike("date", meta);
  if (formats.includes("ipv4") || formats.includes("ipv6")) return stringLike("ip", meta);
  return { kind: "string" };
}

function structType(schema: z.ZodType, def: Def, name: string, meta: SerdeMeta, outer: z.ZodType, pure: boolean): SerdeType {
  const fields: Field[] = [];
  const strict = def.catchall !== undefined && defOf(def.catchall).type === "never";
  const containerDefault = meta.default === true || meta.containerDefault === true;
  const type: SerdeType = {
    kind: "struct",
    name,
    fields,
    deny: meta.denyUnknownFields ?? strict,
    flatten: false,
    containerDefault,
  };
  // A recursive occurrence of the struct (directly, or through a wrapper that keeps its shape) gets this type.
  if (outer === schema || pure) cache.set(schema, type);
  pending.set(type, []);
  for (const [key, fieldSchema] of Object.entries(def.shape ?? {})) {
    fields.push(fieldOf(key, fieldSchema, containerDefault));
  }
  type.flatten = fields.some((f) => f.flatten);
  fill(type, type);
  return type;
}

const nothing = (): unknown => undefined;

function fieldOf(key: string, schema: z.ZodType, containerDefault: boolean): Field {
  const u = unwrap(schema);
  const type = serdeTypeOf(schema);
  const flatten = u.meta.flatten === true;
  // What a missing field reads as is decided on first use: the type of a recursive field is complete only once
  // the outermost type is built.
  let decided: { missing: Field["missing"]; fallback: () => unknown } | undefined;
  const decide = (): { missing: Field["missing"]; fallback: () => unknown } => {
    if (decided !== undefined) return decided;
    if (u.zodDefault !== undefined) {
      const node = u.zodDefault;
      decided = { missing: "default", fallback: () => node.parse(undefined) };
    } else if (fieldDefault(u) || (containerDefault && type.kind !== "option")) {
      decided = { missing: "default", fallback: () => rustDefault(type) };
    } else if (type.kind === "option" && u.outs.length === 0) {
      // `Option<T>` (T's own `Deserialize` may be a stage inside the option). An outer stage is a
      // `deserialize_with` hook: without a default, a missing field is `missing field`, as serde_derive does.
      decided = { missing: "none", fallback: nothing };
    } else {
      decided = { missing: "error", fallback: nothing };
    }
    return decided;
  };
  return {
    key,
    type,
    get missing() {
      return decide().missing;
    },
    get fallback() {
      return decide().fallback;
    },
    flatten,
    nullOut: u.meta.doubleOption === true ? null : undefined,
  };
}

/// Whether a field's own `#[serde(default)]` is set: `fieldDefault`, `default` on a wrapper, or `default` on a
/// core type that is not a struct (on a struct it is the container default).
function fieldDefault(u: Unwrapped): boolean {
  if (u.meta.fieldDefault === true || u.wrapperDefault) return true;
  return u.coreDefault && defOf(u.core).type !== "object";
}

/// `Default::default()` of a type.
export function rustDefault(type: SerdeType): unknown {
  const value = ((): unknown => {
    switch (type.kind) {
      case "bool":
        return false;
      case "int":
        return type.bigint ? 0n : 0;
      case "float":
        return 0;
      case "string":
        return "";
      case "seq":
        return [];
      case "map":
        return {};
      case "value":
        return null;
      case "unit":
        return null;
      case "struct": {
        const out: Record<string, unknown> = {};
        for (const f of type.fields) {
          const v = f.type.kind === "option" ? undefined : rustDefault(f.type);
          if (v !== undefined) out[f.key] = v;
        }
        return out;
      }
      case "tuple":
        return type.items.map((item) => rustDefault(item));
      default:
        return undefined;
    }
  })();
  return value;
}

/// An internally tagged enum's variants. A variant's struct may still be under construction (the enum is met
/// again inside one of its own variants, e.g. through a flattened copy of it): its fields are read once complete.
function variantsOf(options: z.ZodType[], tag: string, deny: boolean): Variant[] {
  const variants: Variant[] = [];
  for (const option of options) {
    const def = defOf(option);
    const tagSchema = def.shape?.[tag];
    const tagDef = tagSchema === undefined ? undefined : defOf(tagSchema);
    const names = (tagDef?.values ?? Object.values(tagDef?.entries ?? {})).map(String);
    const explicit = metaOf(option).name;
    const own: Variant[] = names.map((name) => ({ name, ident: explicit ?? pascal(name), type: null, newtype: false }));
    variants.push(...own);
    whenComplete(serdeTypeOf(option), (struct) => {
      const rest: SerdeType =
        struct.kind === "struct" ? { ...struct, fields: struct.fields.filter((f) => f.key !== tag) } : struct;
      const unit = rest.kind === "struct" && rest.fields.length === 0 && !rest.deny;
      const type = deny && rest.kind === "struct" ? { ...rest, deny: true } : rest;
      for (const v of own) v.type = unit ? null : type;
    });
  }
  return variants;
}

/// Whether a variant's type reads as a newtype variant (anything but a struct), once the type is complete.
function newtypeOnce(variant: Variant): Variant {
  const type = variant.type;
  if (type !== null) whenComplete(type, (t) => (variant.newtype = t.kind !== "struct"));
  return variant;
}

/// `snake_case` → `PascalCase` (undoing `rename_all = "snake_case"`).
function pascal(wire: string): string {
  return wire
    .split(/[_\-\s]+/)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

function unionType(def: Def, name: string, meta: SerdeMeta): SerdeType {
  const options = def.options ?? [];
  if (meta.external === true) {
    const variants: Variant[] = [];
    for (const option of options) {
      const od = defOf(option);
      if (od.type === "literal" || od.type === "enum") {
        for (const v of od.values ?? Object.values(od.entries ?? {})) variants.push({ name: String(v), ident: String(v), type: null, newtype: false });
      } else if (od.type === "object") {
        for (const [key, inner] of Object.entries(od.shape ?? {})) {
          variants.push(newtypeOnce({ name: key, ident: key, type: serdeTypeOf(inner), newtype: false }));
        }
      }
    }
    return { kind: "external", name, variants };
  }
  const tag = meta.tag ?? (meta.untagged === true ? undefined : def.discriminator);
  if (tag !== undefined && meta.content !== undefined) {
    const variants: Variant[] = [];
    for (const option of options) {
      const od = defOf(option);
      const tagDef = od.shape?.[tag] === undefined ? undefined : defOf(od.shape[tag] as z.ZodType);
      const names = (tagDef?.values ?? Object.values(tagDef?.entries ?? {})).map(String);
      const contentSchema = od.shape?.[meta.content];
      const t = contentSchema === undefined ? null : serdeTypeOf(contentSchema);
      for (const n of names) variants.push(newtypeOnce({ name: n, ident: pascal(n), type: t, newtype: false }));
    }
    return { kind: "adjacent", name, tag, content: meta.content, variants, deny: meta.denyUnknownFields === true };
  }
  if (tag !== undefined) {
    return { kind: "tagged", name, tag, variants: variantsOf(options, tag, meta.denyUnknownFields === true) };
  }
  const types = options.map((option) => serdeTypeOf(option));
  if (meta.untagged !== true && types.every((t) => t.kind === "enum")) {
    return unitEnum(name, types.flatMap((t) => (t.kind === "enum" ? t.variants : [])), meta);
  }
  return { kind: "untagged", name, variants: types };
}

/// `z.lazy`: the inner type (a recursive occurrence gets the lazy node's placeholder, see [`serdeTypeOf`]).
function lazyType(def: Def): SerdeType {
  if (def.getter === undefined) return { kind: "value" };
  const inner = def.getter();
  // `z.json()`: a lazy union of exactly the JSON shapes (string, number, boolean, null, array, record).
  const innerDef = defOf(inner);
  if (innerDef.type === "union" && isJsonShapes(innerDef.options ?? [])) return { kind: "value" };
  return serdeTypeOf(inner);
}

const JSON_SHAPES = ["array", "boolean", "null", "number", "record", "string"];

/// Whether `options` are `z.json()`'s: one of each JSON shape and nothing else.
function isJsonShapes(options: readonly z.ZodType[]): boolean {
  if (options.length !== JSON_SHAPES.length) return false;
  const types = options.map((option) => defOf(option).type).toSorted();
  return types.every((type, i) => type === JSON_SHAPES[i]);
}
