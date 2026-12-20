// The config API spec model, its checks, and its serde representation.
//
// Representation:
// - Wire types use snake_case keys. `FieldKind` is a union tagged by `type`.
//   `Field` merges a `FieldKind` with its own keys using serde `flatten`.
//   `Option<T>` is absent (`undefined`) when unset.
//   Serde-defaulted `Vec`, `BTreeMap`, and `bool` members are present after parsing.
// - `BTreeMap`s are plain objects. Iteration and serialization sort keys in UTF-8 byte order with `byteOrder`.
//   JavaScript objects otherwise keep insertion order.
// - Core's serde layer parses `ApiSpecBodySchema`, a zod mirror of the Rust types.
//   `jsonBody` reads request bodies. `fromValue` (`serde_json::from_value`) reads `_validate` inputs and stored rows.
//   Errors use serde's text.
// - Rust `Result` functions that return issues use `Issue[]` here.
//   Only `parseApiSpec` throws, as documented below.

import { z } from "zod";

import {
  compareUtf8,
  F64,
  f64,
  f64Num,
  formatF64,
  fromValue,
  i64Exact,
  numberOf,
  serde,
  SerdeError,
  sortKeys,
  u32,
  u8,
  value as jsonValue,
} from "../../../core/index.ts";
import { check } from "./values.ts";

/** Columns every generated table has besides the spec's fields. */
export const META_COLUMNS = ["id", "created_at", "updated_at", "created_by", "updated_by"] as const;
const MAX_FIELDS = 100;
const MAX_SLUG = 30;
const MAX_FIELD_NAME = 40;
const MAX_RULE_NAME = 24;

/** A config API: one record type with typed fields, stored in the table `omz.x_<slug>`. */
export interface ApiSpec {
  title: string;
  description: string;
  /** Field name (`^[a-z][a-z0-9_]{0,39}$`) to its type. */
  fields: Record<string, Field>;
  /** The string, text or enum fields `q` searches; all of them when empty. */
  search: string[];
  /** The field shown as a record's title. */
  title_field?: string | undefined;
  rules: Rules;
}

/** The keys of a field besides its kind. */
export interface FieldMeta {
  title?: string | undefined;
  description?: string | undefined;
  required: boolean;
  /** A literal, or `$actor` (person), `$now` (datetime), `$today` (date). */
  default?: unknown;
  /** Renames the column of the stored field with this name instead of adding a new column. */
  from?: string | undefined;
}

/** A field: its kind (flattened, tagged by `type`) and its own keys. */
export type Field = FieldKind & FieldMeta;

export interface StringKind {
  type: "string";
  max?: number | undefined;
  /** Assigned by the server on create; never sent by clients. */
  sequence?: Sequence | undefined;
}
export interface TextKind {
  type: "text";
  max?: number | undefined;
}
export interface IntegerKind {
  type: "integer";
  /** An `i64`: a `bigint` beyond 2^53. */
  min?: number | bigint | undefined;
  max?: number | bigint | undefined;
}
export interface NumberKind {
  type: "number";
  min?: number | undefined;
  max?: number | undefined;
}
export interface BooleanKind {
  type: "boolean";
}
/** `YYYY-MM-DD` */
export interface DateKind {
  type: "date";
}
/** RFC 3339 */
export interface DatetimeKind {
  type: "datetime";
}
export interface EnumKind {
  type: "enum";
  values: string[];
}
/** The id of a record of the config API `to`. */
export interface RefKind {
  type: "ref";
  to: string;
}
/** The id of a person. */
export interface PersonKind {
  type: "person";
}
export interface JsonKind {
  type: "json";
}
export interface ArrayKind {
  type: "array";
  items: FieldKind;
}

export type FieldKind =
  | StringKind
  | TextKind
  | IntegerKind
  | NumberKind
  | BooleanKind
  | DateKind
  | DatetimeKind
  | EnumKind
  | RefKind
  | PersonKind
  | JsonKind
  | ArrayKind;

/** The `type` tags of `FieldKind`, in declaration order (serde's variant index). */
export const FIELD_KINDS = [
  "string",
  "text",
  "integer",
  "number",
  "boolean",
  "date",
  "datetime",
  "enum",
  "ref",
  "person",
  "json",
  "array",
] as const satisfies readonly FieldKind["type"][];

/** How values of a kind are stored and compared. */
export type Class = "text" | "int" | "num" | "bool" | "date" | "time" | "uuid" | "json";
export const Class = {
  Text: "text",
  Int: "int",
  Num: "num",
  Bool: "bool",
  Date: "date",
  Time: "time",
  Uuid: "uuid",
  Json: "json",
} as const satisfies Record<string, Class>;

/** `Class::pg`: the PostgreSQL column type of a class. */
export function classPg(c: Class): string {
  switch (c) {
    case "text":
      return "text";
    case "int":
      return "bigint";
    case "num":
      return "double precision";
    case "bool":
      return "boolean";
    case "date":
      return "date";
    case "time":
      return "timestamptz";
    case "uuid":
      return "uuid";
    case "json":
      return "jsonb";
  }
}

/** `Class::of_meta`: the class of a meta column. */
export function classOfMeta(column: string): Class | undefined {
  switch (column) {
    case "id":
    case "created_by":
    case "updated_by":
      return "uuid";
    case "created_at":
    case "updated_at":
      return "time";
    default:
      return undefined;
  }
}

/** `FieldKind::class`. */
export function kindClass(kind: FieldKind): Class {
  switch (kind.type) {
    case "string":
    case "text":
    case "enum":
      return "text";
    case "integer":
      return "int";
    case "number":
      return "num";
    case "boolean":
      return "bool";
    case "date":
      return "date";
    case "datetime":
      return "time";
    case "ref":
    case "person":
      return "uuid";
    case "json":
    case "array":
      return "json";
  }
}

/** `FieldKind::sequence`. */
export function kindSequence(kind: FieldKind): Sequence | undefined {
  return kind.type === "string" ? kind.sequence : undefined;
}

/** A server-assigned number rendered into `format` at `{n}`, zero-padded to `pad` digits. */
export interface Sequence {
  format: string;
  pad: number;
  /** An `i64`: a `bigint` beyond 2^53. */
  start: number | bigint;
}

/** Integrity rules the server checks on every write. */
export interface Rules {
  /** Field sets no two records may share while all their values are set. */
  unique: Unique[];
  /** Fields that never change once set. */
  immutable: string[];
  /** Enum fields whose value moves only along `allowed`. */
  transitions: Record<string, Transition>;
  /** Records are never updated or deleted. */
  append_only: boolean;
  /** Records are never deleted. */
  no_delete: boolean;
}

/** `Rules::default()`. */
export function defaultRules(): Rules {
  return { unique: [], immutable: [], transitions: {}, append_only: false, no_delete: false };
}

/** `Rules::is_empty`: whether the rules equal the defaults. */
export function rulesIsEmpty(rules: Rules): boolean {
  return (
    rules.unique.length === 0 &&
    rules.immutable.length === 0 &&
    Object.keys(rules.transitions).length === 0 &&
    !rules.append_only &&
    !rules.no_delete
  );
}

export interface Unique {
  /** `^[a-z][a-z0-9_]{0,23}$` */
  name: string;
  fields: string[];
}

export interface Transition {
  /** Values a new record may start with; any value when empty. */
  initial: string[];
  /** From value to the values it may move to; a value without an entry is final. */
  allowed: Record<string, string[]>;
}

/** One problem in a spec: where and why. */
export interface Issue {
  path: string;
  reason: string;
}

/** `Issue::at`. */
export function issueAt(path: string, reason: string): Issue {
  return { path, reason };
}

/** `^[a-z][a-z0-9-]{0,29}$`: the slug of a config API. */
export function isSlug(slug: string): boolean {
  return word(slug, MAX_SLUG, "-");
}

/** `^[a-z][a-z0-9_]{0,39}$`: a field name, also its column name. */
export function isFieldName(name: string): boolean {
  return word(name, MAX_FIELD_NAME, "_");
}

/** The generated table of a config API: `omz.x_<slug with - as _>`. */
export function table(slug: string): string {
  return `omz.x_${slug.replaceAll("-", "_")}`;
}

/** A checked field name as a quoted SQL identifier. */
export function quote(name: string): string {
  return `"${name}"`;
}

function isAsciiLower(c: string): boolean {
  return c >= "a" && c <= "z" && c.length === 1;
}

function word(text: string, max: number, joiner: string): boolean {
  const first = text[0];
  if (first === undefined || !isAsciiLower(first) || utf8Length(text) > max) return false;
  for (const c of text.slice(1)) {
    if (!(isAsciiLower(c) || (c >= "0" && c <= "9") || c === joiner)) return false;
  }
  return true;
}

/** `ApiSpec::issues`: every problem of the spec, empty when it is valid. `refsOk` says whether a `ref` target exists. */
export function specIssues(spec: ApiSpec, refsOk: (to: string) => boolean): Issue[] {
  const out: Issue[] = [];
  // `str::trim` as JS `trim`: they differ only on U+0085 (Rust trims it) and U+FEFF (JS trims it).
  if (spec.title.trim() === "" || charCount(spec.title) > 200) {
    out.push(issueAt("title", "must be 1-200 characters"));
  }
  const names = sortedKeys(spec.fields);
  if (names.length === 0 || names.length > MAX_FIELDS) {
    out.push(issueAt("fields", "must have 1-100 fields"));
  }
  for (const name of names) {
    fieldIssues(`fields.${name}`, name, own(spec.fields, name) as Field, refsOk, out);
  }
  searchIssues(spec, out);
  ruleIssues(spec, out);
  return out;
}

function searchIssues(spec: ApiSpec, out: Issue[]): void {
  spec.search.forEach((name, i) => {
    const field = own(spec.fields, name);
    if (field === undefined || kindClass(field) !== "text") {
      out.push(issueAt(`search[${i}]`, "must name a string, text or enum field"));
    }
  });
  if (spec.title_field !== undefined && spec.title_field !== null && own(spec.fields, spec.title_field) === undefined) {
    out.push(issueAt("title_field", "must name a field"));
  }
}

function ruleIssues(spec: ApiSpec, out: Issue[]): void {
  const names = new Set<string>();
  spec.rules.unique.forEach((unique, i) => {
    const path = `rules.unique[${i}]`;
    // `!word(..) || !names.insert(..)`: the insert only happens when the name is a word.
    let bad = !word(unique.name, MAX_RULE_NAME, "_");
    if (!bad) {
      if (names.has(unique.name)) bad = true;
      else names.add(unique.name);
    }
    if (bad) {
      out.push(issueAt(`${path}.name`, "must be a distinct name matching ^[a-z][a-z0-9_]{0,23}$"));
    }
    if (unique.fields.length === 0 || unique.fields.length > 4) {
      out.push(issueAt(`${path}.fields`, "must list 1-4 fields"));
    }
    unique.fields.forEach((name, j) => {
      const field = own(spec.fields, name);
      if (field === undefined || kindClass(field) === "json") {
        out.push(issueAt(`${path}.fields[${j}]`, "must name a field that is not json or array"));
      }
    });
  });
  spec.rules.immutable.forEach((name, i) => {
    if (own(spec.fields, name) === undefined) {
      out.push(issueAt(`rules.immutable[${i}]`, "must name a field"));
    }
  });
  for (const name of sortedKeys(spec.rules.transitions)) {
    transitionIssues(spec, name, own(spec.rules.transitions, name) as Transition, out);
  }
}

function transitionIssues(spec: ApiSpec, name: string, transition: Transition, out: Issue[]): void {
  const path = `rules.transitions.${name}`;
  const field = own(spec.fields, name);
  if (field === undefined || field.type !== "enum") {
    out.push(issueAt(path, "must name an enum field"));
    return;
  }
  const values = field.values;
  const known = (value: string): boolean => values.includes(value);
  if (!transition.initial.every(known)) {
    out.push(issueAt(`${path}.initial`, "must list values of the field"));
  }
  for (const from of sortedKeys(transition.allowed)) {
    const to = own(transition.allowed, from) as string[];
    if (!known(from) || !to.every(known)) {
      out.push(issueAt(`${path}.allowed.${from}`, "must map values of the field to values of the field"));
    }
  }
}

function fieldIssues(
  path: string,
  name: string,
  field: Field,
  refsOk: (to: string) => boolean,
  out: Issue[],
): void {
  if (!isFieldName(name) || (META_COLUMNS as readonly string[]).includes(name)) {
    out.push(
      issueAt(
        path,
        "the name must match ^[a-z][a-z0-9_]{0,39}$ and not be id, created_at, updated_at, created_by or updated_by",
      ),
    );
  }
  if (field.from !== undefined && field.from !== null && !isFieldName(field.from)) {
    out.push(issueAt(`${path}.from`, "must be a field name"));
  }
  const reason = kindIssue(field, refsOk);
  if (reason !== undefined) out.push(issueAt(path, reason));
  if (field.default !== undefined && field.default !== null) {
    const bad = defaultIssue(field, field.default);
    if (bad !== undefined) out.push(issueAt(`${path}.default`, bad));
  }
}

function kindIssue(kind: FieldKind, refsOk: (to: string) => boolean): string | undefined {
  switch (kind.type) {
    case "string":
      if (kind.max === 0) return "max must be at least 1";
      return kind.sequence === undefined ? undefined : sequenceIssue(kind.sequence);
    case "text":
      return kind.max === 0 ? "max must be at least 1" : undefined;
    case "integer":
    case "number":
      return kind.min !== undefined && kind.max !== undefined && kind.min > kind.max
        ? "min must not exceed max"
        : undefined;
    case "enum":
      return enumIssue(kind.values);
    case "ref":
      return !isSlug(kind.to) || !refsOk(kind.to) ? `to: no config API has the slug ${kind.to}` : undefined;
    case "array":
      if (kind.items.type === "array") return "items must not be an array";
      if (kindSequence(kind.items) !== undefined) return "items must not have a sequence";
      return kindIssue(kind.items, refsOk);
    case "boolean":
    case "date":
    case "datetime":
    case "person":
    case "json":
      return undefined;
  }
}

function enumIssue(values: string[]): string | undefined {
  const distinct = new Set(values);
  const bad =
    values.length === 0 || distinct.size !== values.length || values.some((v) => v === "" || charCount(v) > 200);
  return bad ? "values must be distinct, non-empty strings of at most 200 characters" : undefined;
}

function sequenceIssue(sequence: Sequence): string | undefined {
  if (sequence.format.split("{n}").length - 1 !== 1) {
    return "sequence.format must contain {n} exactly once";
  }
  if (sequence.pad > 18) return "sequence.pad must be at most 18";
  return sequence.start < 0 ? "sequence.start must not be negative" : undefined;
}

function defaultIssue(field: Field, value: unknown): string | undefined {
  if (kindSequence(field) !== undefined) return "a sequence field takes no default";
  const token = typeof value === "string" && value.startsWith("$") ? value : undefined;
  if (token !== undefined) {
    if (
      (token === "$actor" && field.type === "person") ||
      (token === "$now" && field.type === "datetime") ||
      (token === "$today" && field.type === "date")
    ) {
      return undefined;
    }
    return `${token} does not fit this field type`;
  }
  const checked = check("default", field, value);
  return checked.ok ? undefined : checked.error.reason;
}

// Rust text and number helpers shared by the apis files.

/** UTF-8 byte length of a string (Rust `str::len`). */
export function utf8Length(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Number of Unicode scalar values (Rust `chars().count()`). */
export function charCount(text: string): number {
  return [...text].length;
}

/** Orders strings as Rust's `BTreeMap<String, _>` does: by UTF-8 bytes (core's `compareUtf8`). */
export const byteOrder: (a: string, b: string) => number = compareUtf8;

/** The own keys of an object, sorted as a `BTreeMap` iterates them. */
export function sortedKeys(object: object): string[] {
  return Object.keys(object).toSorted(byteOrder);
}

/** An own property, never one inherited from `Object.prototype`. */
export function own<T>(object: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/** Sets an own enumerable property, even for keys such as `__proto__`. */
export function put(object: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

/** A JSON value as serde_json's `Value` holds it: objects with their keys in sorted order (core's `sortKeys`). */
export const canonical: (value: unknown) => unknown = sortKeys;

/** Whether a value is a number leaf that is not a plain number: core's [`F64`] or a raw JSON number. */
export function isNumberLeaf(value: unknown): value is F64 | ReturnType<typeof JSON.rawJSON> {
  return value instanceof F64 || (value !== null && typeof value === "object" && JSON.isRawJSON(value));
}

/**
 * A JSON number as serde_json's `Number` holds it: an exact `u64`/`i64` integer or an `f64`.
 * Core's `numberOf` reads plain numbers, [`F64`], raw JSON integers beyond 2^53, and `bigint`.
 */
export type JsonNumber = { kind: "u64" | "i64"; int: bigint; value: number } | { kind: "f64"; value: number };

/** The serde_json `Number` a value stands for, or `undefined` when it is not a number. */
export function jsonNumber(value: unknown): JsonNumber | undefined {
  const n = numberOf(value);
  if (n === undefined) return undefined;
  if (n.kind === "f64") return { kind: "f64", value: n.value };
  return { kind: n.kind, int: BigInt(n.value), value: Number(n.value) };
}

/** Whether a value is a JSON number in any of its forms (`Value::is_number`). */
export function isJsonNumber(value: unknown): boolean {
  return numberOf(value) !== undefined;
}

/** `Value::as_i64`: an integer within `i64`, exact. */
export function asI64(value: unknown): bigint | undefined {
  const n = jsonNumber(value);
  if (n === undefined || n.kind === "f64" || n.int > 2n ** 63n - 1n) return undefined;
  return n.int;
}

/** `Value::as_u64`: a non-negative integer within `u64`, exact. */
export function asU64(value: unknown): bigint | undefined {
  const n = jsonNumber(value);
  return n === undefined || n.kind === "f64" || n.int < 0n ? undefined : n.int;
}

/** `Value::as_f64`: any number as an `f64` (integers rounded as Rust's `as f64` does). */
export function asF64(value: unknown): number | undefined {
  return jsonNumber(value)?.value;
}

/**
 * An exact integer as this code holds one: a plain number when it is safe, else a `bigint` (an `i64`/`u64`
 * field beyond 2^53). `jsonText` writes a `bigint` as an integer; serializers turn it into raw JSON first.
 */
export function exactInt(whole: bigint): number | bigint {
  return whole >= BigInt(Number.MIN_SAFE_INTEGER) && whole <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(whole) : whole;
}

/** An integer field ready for any JSON writer: a plain number, or raw JSON for a `bigint`. */
export function intValue(n: number | bigint): unknown {
  return typeof n === "bigint" ? JSON.rawJSON(n.toString()) : n;
}

/**
 * `Value::from(i64)` / `Value::from(u64)` as core's `parseJson` would hold it: a plain number when it is safe,
 * else raw JSON text.
 */
export function intJson(whole: bigint): unknown {
  return intValue(exactInt(whole));
}

/**
 * Core's `parseJson` representation of `Value::from(f64)` for a finite float.
 * It uses a plain number when JavaScript writes it as serde_json does (`1.5`).
 * It uses core's [`F64`] for `1.0` or `1e-7`, so writers keep serde's text.
 */
export function floatJson(value: number): unknown {
  return formatF64(value) === JSON.stringify(value) ? value : f64(value);
}

/** Rust's `Display` of an `f64` (`1`, `1.5`, `0.0000001`, `1000000000000000000000`). */
export function rustF64(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  const sign = value < 0 || Object.is(value, -0) ? "-" : "";
  if (!Number.isFinite(value)) return `${sign}inf`;
  if (value === 0) return `${sign}0`;
  const [mantissa, exponent] = Math.abs(value).toExponential().split("e") as [string, string];
  const digits = mantissa.replace(".", "");
  const exp = Number(exponent);
  if (exp < 0) return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
  if (digits.length <= exp + 1) return `${sign}${digits}${"0".repeat(exp + 1 - digits.length)}`;
  return `${sign}${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
}

/** A JSON object (not an array, and not a number leaf such as core's `F64` or raw JSON). */
export function isMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !isNumberLeaf(value);
}

// `ApiSpec` read from a request body (`axum::Json<NewApi>` or `axum::Json<ApiUpdate>`).
//
// `serde_json` reads the spec from the byte stream through `serde_path_to_error`.
// Keys follow the order sent, unlike `from_value`.
// Errors name the path (`spec.fields.a.max: …`) and end with ` at line L column C`.
// Core's `deserializeJson` provides this behavior through the matching zod schema in `ApiSpecBodySchema`.
// Core runs no zod checks or transforms.
// `apiSpecFromBody` converts the result to this file's `ApiSpec`, with exact i64s and absent `None`s.
// With the same schema, `fromValue` is `serde_json::from_value` for validation and stored rows.

/** `#[serde(default)] Option<T>`: missing (also from a sequence) or null is `None`. */
const opt = <S extends z.ZodType>(schema: S) => serde(schema.nullish(), { default: true });

const SequenceBody = serde(
  z.object({ format: z.string(), pad: u8().default(0), start: i64Exact().default(1n) }).strict(),
  { name: "Sequence" },
);

/** `FieldKind` (internally tagged by `type`). */
const FieldKindBody: z.ZodType = serde(
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("string"), max: opt(u32()), sequence: opt(SequenceBody) }),
    z.object({ type: z.literal("text"), max: opt(u32()) }),
    z.object({ type: z.literal("integer"), min: opt(i64Exact()), max: opt(i64Exact()) }),
    z.object({ type: z.literal("number"), min: opt(f64Num()), max: opt(f64Num()) }),
    z.object({ type: z.literal("boolean") }),
    z.object({ type: z.literal("date") }),
    z.object({ type: z.literal("datetime") }),
    z.object({ type: z.literal("enum"), values: z.array(z.string()) }),
    z.object({ type: z.literal("ref"), to: z.string() }),
    z.object({ type: z.literal("person") }),
    z.object({ type: z.literal("json") }),
    z.object({ type: z.literal("array"), items: z.lazy(() => FieldKindBody) }),
  ]),
  { name: "FieldKind" },
);

const FieldBody = serde(
  z.object({
    kind: serde(FieldKindBody, { flatten: true }),
    title: opt(z.string()),
    description: opt(z.string()),
    required: z.boolean().default(false),
    default: opt(jsonValue()),
    from: opt(z.string()),
  }),
  { name: "Field" },
);

const UniqueBody = serde(z.object({ name: z.string(), fields: z.array(z.string()) }).strict(), { name: "Unique" });

const TransitionBody = serde(
  z
    .object({
      initial: z.array(z.string()).default(() => []),
      allowed: z.record(z.string(), z.array(z.string())).default(() => ({})),
    })
    .strict(),
  { name: "Transition" },
);

const RulesBody = serde(
  z
    .object({
      unique: z.array(UniqueBody).default(() => []),
      immutable: z.array(z.string()).default(() => []),
      transitions: z.record(z.string(), TransitionBody).default(() => ({})),
      append_only: z.boolean().default(false),
      no_delete: z.boolean().default(false),
    })
    .strict(),
  { name: "Rules" },
);

/**
 * `ApiSpec` in a request body (`NewApi.spec`, `ApiUpdate.spec`).
 * Core's `jsonBody` and `deserializeJson` match axum's `Json` behavior.
 * They preserve input key order and serde_path_to_error's path, line, and column.
 * The output uses core's raw shape: field kinds are under `kind`, and `i64`s are `bigint`s.
 * Convert the result to [`ApiSpec`] with [`apiSpecFromBody`].
 * A zod `.parse` is not serde; read a `Value` with [`parseApiSpec`] or [`deserializeApiSpec`].
 */
export const ApiSpecBodySchema = serde(
  z
    .object({
      title: z.string(),
      description: z.string().default(""),
      fields: z.record(z.string(), FieldBody),
      search: z.array(z.string()).default(() => []),
      title_field: opt(z.string()),
      rules: RulesBody.default(defaultRules),
    })
    .strict(),
  { name: "ApiSpec" },
);

/** Drops `undefined` members and turns exact `i64`s (`bigint`) into this file's integers. */
function bodyKind(raw: Record<string, unknown>): FieldKind {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v === "bigint") put(out, key, exactInt(v));
    else if (key === "items") put(out, key, bodyKind(v as Record<string, unknown>));
    else if (key === "sequence") {
      const s = v as { format: string; pad: number; start: bigint };
      put(out, key, { format: s.format, pad: s.pad, start: exactInt(s.start) });
    } else put(out, key, v);
  }
  return out as unknown as FieldKind;
}

/** What [`ApiSpecBodySchema`] read, as this file's [`ApiSpec`]. */
export function apiSpecFromBody(raw: z.output<typeof ApiSpecBodySchema>): ApiSpec {
  const fields: Record<string, Field> = {};
  for (const name of sortedKeys(raw.fields)) {
    const f = raw.fields[name] as z.output<typeof FieldBody>;
    const out = bodyKind(f.kind as Record<string, unknown>) as unknown as Record<string, unknown>;
    if (f.title !== undefined && f.title !== null) put(out, "title", f.title);
    if (f.description !== undefined && f.description !== null) put(out, "description", f.description);
    put(out, "required", f.required);
    if (f.default !== undefined && f.default !== null) put(out, "default", f.default);
    if (f.from !== undefined && f.from !== null) put(out, "from", f.from);
    put(fields, name, out);
  }
  const spec: ApiSpec = {
    title: raw.title,
    description: raw.description,
    fields,
    search: raw.search,
    rules: raw.rules as Rules,
  };
  if (raw.title_field !== undefined && raw.title_field !== null) spec.title_field = raw.title_field;
  return spec;
}

/** The old name of [`ApiSpecBodySchema`] (re-exported by the module's index). */
export const ApiSpecSchema = ApiSpecBodySchema;

/** A `serde_json::from_value` result: the value, or core's `SerdeError` (its message is serde's text). */
export type Deserialized<T> = { ok: true; value: T } | { ok: false; error: SerdeError };

function attempt<T>(read: () => T): Deserialized<T> {
  try {
    return { ok: true, value: read() };
  } catch (error) {
    if (error instanceof SerdeError) return { ok: false, error };
    throw error;
  }
}

/** `serde_json::from_value::<ApiSpec>` (the validate handler, stored rows) through core's serde layer. */
export function parseApiSpec(value: unknown): ApiSpec {
  return apiSpecFromBody(fromValue(ApiSpecBodySchema, value));
}

/** [`parseApiSpec`] as a result instead of a thrown `SerdeError`. */
export function deserializeApiSpec(value: unknown): Deserialized<ApiSpec> {
  return attempt(() => parseApiSpec(value));
}

/** `serde_json::from_value::<FieldKind>`; throws core's `SerdeError`. */
export function parseFieldKind(value: unknown): FieldKind {
  return bodyKind(fromValue(FieldKindBody, value) as Record<string, unknown>);
}

/** [`parseFieldKind`] as a result. */
export function deserializeFieldKind(value: unknown): Deserialized<FieldKind> {
  return attempt(() => parseFieldKind(value));
}

/** `serde_json::from_value::<Transition>`. */
export function deserializeTransition(value: unknown): Deserialized<Transition> {
  return attempt(() => fromValue(TransitionBody, value) as Transition);
}

// Serialization exactly as serde does it.

function setIf(out: Record<string, unknown>, key: string, value: unknown, keep: boolean): void {
  if (keep) put(out, key, value);
}

/** `Sequence` as serde writes it. */
export function serializeSequence(sequence: Sequence): unknown {
  return { format: sequence.format, pad: sequence.pad, start: intValue(sequence.start) };
}

/** `FieldKind` as serde writes it: the `type` tag first, then the variant's fields, `None`s left out. */
export function serializeFieldKind(kind: FieldKind): Record<string, unknown> {
  const out: Record<string, unknown> = { type: kind.type };
  switch (kind.type) {
    case "string":
      setIf(out, "max", kind.max, kind.max !== undefined && kind.max !== null);
      if (kind.sequence !== undefined && kind.sequence !== null) {
        put(out, "sequence", serializeSequence(kind.sequence));
      }
      break;
    case "text":
      setIf(out, "max", kind.max, kind.max !== undefined && kind.max !== null);
      break;
    case "integer":
      if (kind.min !== undefined && kind.min !== null) put(out, "min", intValue(kind.min));
      if (kind.max !== undefined && kind.max !== null) put(out, "max", intValue(kind.max));
      break;
    case "number":
      // Rust `Option<f64>`: serde writes `0.0`, `1.5`; core's `f64` keeps that through `jsonText`.
      if (kind.min !== undefined && kind.min !== null) put(out, "min", f64(kind.min));
      if (kind.max !== undefined && kind.max !== null) put(out, "max", f64(kind.max));
      break;
    case "enum":
      put(out, "values", [...kind.values]);
      break;
    case "ref":
      put(out, "to", kind.to);
      break;
    case "array":
      put(out, "items", serializeFieldKind(kind.items));
      break;
    case "boolean":
    case "date":
    case "datetime":
    case "person":
    case "json":
      break;
  }
  return out;
}

/** `Field` as serde writes it: the flattened kind, then `title`, `description`, `required`, `default`, `from`. */
export function serializeField(field: Field): Record<string, unknown> {
  const out = serializeFieldKind(field);
  setIf(out, "title", field.title, field.title !== undefined && field.title !== null);
  setIf(out, "description", field.description, field.description !== undefined && field.description !== null);
  setIf(out, "required", true, field.required === true);
  setIf(out, "default", canonical(field.default), field.default !== undefined && field.default !== null);
  setIf(out, "from", field.from, field.from !== undefined && field.from !== null);
  return out;
}

/** `Transition` as serde writes it. */
export function serializeTransition(transition: Transition): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  setIf(out, "initial", [...transition.initial], transition.initial.length > 0);
  const allowed: Record<string, unknown> = {};
  for (const from of sortedKeys(transition.allowed)) put(allowed, from, [...(own(transition.allowed, from) ?? [])]);
  put(out, "allowed", allowed);
  return out;
}

/** `Rules` as serde writes it. */
export function serializeRules(rules: Rules): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  setIf(
    out,
    "unique",
    rules.unique.map((u) => ({ name: u.name, fields: [...u.fields] })),
    rules.unique.length > 0,
  );
  setIf(out, "immutable", [...rules.immutable], rules.immutable.length > 0);
  const names = sortedKeys(rules.transitions);
  if (names.length > 0) {
    const transitions: Record<string, unknown> = {};
    for (const name of names) put(transitions, name, serializeTransition(own(rules.transitions, name) as Transition));
    put(out, "transitions", transitions);
  }
  setIf(out, "append_only", true, rules.append_only);
  setIf(out, "no_delete", true, rules.no_delete);
  return out;
}

/**
 * `ApiSpec` as serde writes it with `serde_json::to_value` or `to_writer`.
 * Keys follow declaration order, except `fields` and maps in `rules`, which are sorted.
 * Empty `search`, absent `title_field`, and default `rules` are omitted.
 *
 * Number-field bounds use core `F64` values.
 * Serialize the result with core's `jsonText`, `json(c, …)`, or `jsonResponse`.
 * Do not use `c.json` or `JSON.stringify`; they write `0` for serde's `0.0`.
 *
 * JavaScript objects put integer-like keys (`"1"`, `"10"`) first regardless of insertion order.
 * `apiSpecJson` writes serde's exact text, including key order.
 */
export function serializeApiSpec(spec: ApiSpec): unknown {
  const out: Record<string, unknown> = { title: spec.title, description: spec.description };
  const fields: Record<string, unknown> = {};
  for (const name of sortedKeys(spec.fields)) put(fields, name, serializeField(own(spec.fields, name) as Field));
  put(out, "fields", fields);
  setIf(out, "search", [...spec.search], spec.search.length > 0);
  setIf(out, "title_field", spec.title_field, spec.title_field !== undefined && spec.title_field !== null);
  setIf(out, "rules", serializeRules(spec.rules), !rulesIsEmpty(spec.rules));
  return out;
}
