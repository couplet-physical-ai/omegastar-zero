//! The `OpenAPI` document every module describes its operations with, merged and serialized
//! exactly as utoipa 6 (without `preserve_order`) and serde_json do, so `/api/openapi.json` keeps its bytes.
//! Values may hold [`F64`] (a Rust `f64`) and `JSON.rawJSON` numbers; both are leaves, kept as they are.

import { F64, formatF64, parseJson } from "./json.ts";

/** A JSON Schema object, or a `$ref` to one. */
export type Schema = Record<string, unknown>;

/** A `$ref` to a component. */
export type Ref = { $ref: string; [key: string]: unknown };

/** Scheme name to scopes. */
export type SecurityRequirement = Record<string, string[]>;

export type ExternalDocs = { url: string; description?: string | null; [key: string]: unknown };

export type Contact = { name?: string; url?: string; email?: string; [key: string]: unknown };

export type License = { name: string; url?: string; identifier?: string; [key: string]: unknown };

export type Info = {
  title: string;
  description?: string;
  termsOfService?: string;
  contact?: Contact;
  license?: License;
  version: string;
  [key: string]: unknown;
};

export type Server = {
  url: string;
  description?: string;
  name?: string;
  variables?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
};

export type Tag = {
  name: string;
  summary?: string;
  description?: string;
  parent?: string;
  kind?: string;
  externalDocs?: ExternalDocs;
  [key: string]: unknown;
};

export type Parameter = {
  name?: string;
  in?: string;
  description?: string;
  required?: boolean;
  deprecated?: boolean;
  schema?: Schema;
  [key: string]: unknown;
};

export type RequestBody = {
  description?: string;
  content?: Record<string, Record<string, unknown>>;
  required?: boolean;
  [key: string]: unknown;
};

export type Response = {
  summary?: string;
  description?: string;
  headers?: Record<string, Record<string, unknown>>;
  content?: Record<string, Record<string, unknown>>;
  links?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
};

export type Operation = {
  tags?: string[];
  summary?: string;
  description?: string;
  operationId?: string;
  externalDocs?: ExternalDocs;
  parameters?: Parameter[];
  requestBody?: RequestBody;
  responses?: Record<string, Response>;
  callbacks?: Record<string, unknown>;
  deprecated?: boolean;
  security?: SecurityRequirement[];
  servers?: Server[];
  [key: string]: unknown;
};

export type PathItem = {
  $ref?: string;
  summary?: string;
  description?: string;
  servers?: Server[];
  parameters?: Parameter[];
  get?: Operation;
  put?: Operation;
  post?: Operation;
  delete?: Operation;
  options?: Operation;
  head?: Operation;
  patch?: Operation;
  trace?: Operation;
  query?: Operation;
  additionalOperations?: Record<string, Operation>;
  [key: string]: unknown;
};

/** Path template to its item; keys starting with `x-` are extensions. */
export type Paths = Record<string, PathItem>;

export type Components = {
  schemas?: Record<string, Schema>;
  responses?: Record<string, Response>;
  parameters?: Record<string, Parameter>;
  examples?: Record<string, Record<string, unknown>>;
  requestBodies?: Record<string, RequestBody>;
  headers?: Record<string, Record<string, unknown>>;
  links?: Record<string, Record<string, unknown>>;
  callbacks?: Record<string, unknown>;
  pathItems?: Record<string, PathItem>;
  mediaTypes?: Record<string, Record<string, unknown>>;
  securitySchemes?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
};

/** The root of an `OpenAPI` document, as plain JSON. A key that is present (even `[]` or `{}`) is `Some`. */
export type OpenApi = {
  openapi: string;
  info: Info;
  servers?: Server[];
  paths: Paths;
  webhooks?: Paths;
  components?: Components;
  security?: SecurityRequirement[];
  tags?: Tag[];
  externalDocs?: ExternalDocs;
  jsonSchemaDialect?: string;
  $schema?: string;
  $self?: string;
  [key: string]: unknown;
};

/** The version utoipa writes by default. */
export const OPENAPI_VERSION = "3.1.0";

/** `OpenApi::default()`: no title, no version, no paths. */
export function emptyOpenApi(): OpenApi {
  return { openapi: OPENAPI_VERSION, info: { title: "", version: "" }, paths: {} };
}

/** `OpenApi::new(Info::new(title, version), Paths::new())`. */
export function newOpenApi(title: string, version: string): OpenApi {
  return { openapi: OPENAPI_VERSION, info: { title, version }, paths: {} };
}

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace", "query"] as const;

/**
 * `OpenApi::merge` adds missing servers, paths, schemas, and responses from `other`.
 * It also adds missing security schemes, security requirements, and tags.
 * When a path exists in both documents, its target item stays and missing operations are added.
 * Components compare by name; servers, requirements, and tags compare as whole values.
 * The merge omits `info`, `openapi`, `webhooks`, and `externalDocs`.
 * It also omits dialect fields, `$schema`, `$self`, extensions, and other component kinds.
 * Values from `other` are copied, leaving `other` unchanged.
 */
export function mergeOpenApi(target: OpenApi, other: OpenApi): void {
  if (other.servers != null) {
    target.servers = appendMissing(target.servers ?? [], other.servers, SERVER);
  }
  const otherPaths = isObject(other.paths) ? other.paths : {};
  if (Object.keys(otherPaths).some((key) => !isExtension(key))) {
    if (!isObject(target.paths)) {
      target.paths = {};
    }
    const paths = target.paths;
    for (const [path, item] of Object.entries(otherPaths)) {
      if (isExtension(path) || item === undefined) {
        continue;
      }
      const existing = paths[path];
      if (Object.hasOwn(paths, path) && isObject(existing)) {
        mergeOperations(existing, item);
      } else {
        paths[path] = copy(item);
      }
    }
    for (const [key, value] of Object.entries(otherPaths)) {
      if (isExtension(key) && value !== undefined) {
        paths[key] = copy(value);
      }
    }
  }
  if (other.components != null) {
    target.components ??= {};
    const components = target.components;
    for (const kind of ["schemas", "responses", "securitySchemes"] as const) {
      const theirs = other.components[kind];
      if (!isObject(theirs)) {
        continue;
      }
      const ours: Record<string, unknown> = isObject(components[kind]) ? components[kind] : {};
      const added = Object.entries(theirs).filter(
        ([name, value]) => value !== undefined && !Object.hasOwn(ours, name),
      );
      if (added.length > 0) {
        for (const [name, value] of added) {
          ours[name] = copy(value);
        }
        (components as Record<string, unknown>)[kind] = ours;
      }
    }
  }
  if (other.security != null) {
    target.security = appendMissing(target.security ?? [], other.security, SECURITY_REQUIREMENT);
  }
  if (other.tags != null) {
    target.tags = appendMissing(target.tags ?? [], other.tags, TAG);
  }
}

/** `PathItem::merge_operations`: the operations `item` has and `target` lacks. */
function mergeOperations(target: PathItem, item: PathItem): void {
  for (const method of METHODS) {
    if (item[method] != null && target[method] == null) {
      target[method] = copy(item[method]);
    }
  }
  const theirs = item.additionalOperations;
  if (isObject(theirs)) {
    const ours: Record<string, Operation> = isObject(target.additionalOperations)
      ? target.additionalOperations
      : {};
    let changed = false;
    for (const [method, operation] of Object.entries(theirs)) {
      if (operation !== undefined && !Object.hasOwn(ours, method)) {
        ours[method] = copy(operation);
        changed = true;
      }
    }
    if (changed) {
      target.additionalOperations = ours;
    }
  }
}

/** `retain(|x| !ours.contains(x))` then `append`: duplicates inside `theirs` stay. */
function appendMissing<T>(ours: T[], theirs: T[], kind: Kind): T[] {
  const known = new Set(ours.map((item) => emit(kind(item))));
  const added = theirs.filter((item) => !known.has(emit(kind(item))));
  return [...ours, ...added.map((item) => copy(item))];
}

/** The document as utoipa serializes it with serde_json: struct fields in declaration order, maps sorted. */
export function serializeOpenApi(doc: OpenApi): string {
  return emit(OPENAPI(doc));
}

/**
 * Models a document after a round trip through utoipa's types.
 * Unknown fields are dropped. Empty optional fields are omitted; missing required fields receive defaults.
 * Keys follow utoipa's order.
 * JS objects put array-index-like keys first. [`serializeOpenApi`] avoids JS object ordering.
 */
export function normalizeOpenApi(doc: OpenApi): OpenApi {
  return toPlain(OPENAPI(doc)) as OpenApi;
}

/** A JSON value as serde_json writes a `serde_json::Value`: compact, object keys sorted. */
export function serializeValue(value: unknown): string {
  return emit(plain(value));
}

/**
 * `serde_json::to_value(&openapi)` produces a `serde_json::Value` document.
 * MCP tools and commands read operations from the resulting value.
 * Object keys are sorted. Floats use [`F64`], and integers above 2^53 remain raw JSON.
 */
export function openApiValue(doc: OpenApi): unknown {
  return parseJson(serializeOpenApi(doc));
}

/** A deep copy of `doc` that keeps [`F64`] and raw JSON leaves as they are (`structuredClone` would not). */
export function copyOpenApi(doc: OpenApi): OpenApi {
  return copy(doc);
}

/** A deep copy that keeps [`F64`] and raw JSON leaves as they are (`structuredClone` would not). */
function copy<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => copy(item)) as T;
  }
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(out, key, { value: copy(value[key]), enumerable: true, writable: true, configurable: true });
    }
    return out as T;
  }
  return value;
}

// --- the serializer ---

/** A value ready to write, with object keys in their final order. */
type Node = null | boolean | number | string | Node[] | Ordered | Leaf;

/** A number `JSON.stringify` writes as serde_json would: an [`F64`] or a `JSON.rawJSON` value. */
type Leaf = F64 | ReturnType<typeof JSON.rawJSON>;

function isLeaf(value: unknown): value is Leaf {
  return value instanceof F64 || (typeof value === "object" && value !== null && JSON.isRawJSON(value));
}

class Ordered {
  constructor(readonly entries: [string, Node][]) {}
}

type Kind = (value: unknown) => Node;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isLeaf(value);
}

function isExtension(key: string): boolean {
  return key.startsWith("x-");
}

/** Orders keys by code point, which is the byte order of their UTF-8 that a `BTreeMap<String, _>` uses. */
export function compareKeys(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) {
      return codeUnitRank(x) - codeUnitRank(y);
    }
  }
  return a.length - b.length;
}

/** Surrogates (U+D800 to U+DFFF) encode code points above U+FFFF, so they rank above U+E000 to U+FFFF. */
function codeUnitRank(unit: number): number {
  if (unit < 0xd800) {
    return unit;
  }
  return unit < 0xe000 ? unit + 0x2000 : unit - 0x800;
}

function sortedKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value).toSorted(compareKeys);
}

/** A `serde_json::Value`: objects with sorted keys. */
function plain(value: unknown): Node {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : plain(item)));
  }
  if (isObject(value)) {
    return new Ordered(
      sortedKeys(value)
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, plain(value[key])]),
    );
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" || typeof value === "boolean" || isLeaf(value)) {
    return value;
  }
  return null;
}

const I64_LIMIT = 2 ** 63;

/**
 * Utoipa's `Number` covers `multipleOf`, `maximum`, and `minimum`.
 * It also covers `exclusiveMaximum` and `exclusiveMinimum`.
 * `omit_decimal_zero` writes integers as integers.
 * Whole `f64` values within `i64` also become integers, saturating at `i64::MAX`.
 * Other `f64` values use serde_json's float format.
 */
const NUMBER: Kind = (number) => {
  // A plain number beyond 2^53 can only be an f64 (parseJson keeps larger integers as raw JSON text).
  const float = number instanceof F64 || (typeof number === "number" && !Number.isSafeInteger(number));
  const n = number instanceof F64 ? number.value : number;
  if (typeof n !== "number") {
    return plain(number);
  }
  if (!Number.isInteger(n) || (float && (n < -I64_LIMIT || n > I64_LIMIT))) {
    return JSON.rawJSON(formatF64(n));
  }
  if (Number.isSafeInteger(n)) {
    return n === 0 ? 0 : n;
  }
  return JSON.rawJSON(n >= I64_LIMIT && float ? "9223372036854775807" : BigInt(n).toString());
};

function emit(node: Node): string {
  if (node instanceof Ordered) {
    return `{${node.entries.map(([key, value]) => `${JSON.stringify(key)}:${emit(value)}`).join(",")}}`;
  }
  if (Array.isArray(node)) {
    return `[${node.map(emit).join(",")}]`;
  }
  return JSON.stringify(node);
}

function toPlain(node: Node): unknown {
  if (node instanceof Ordered) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of node.entries) {
      out[key] = toPlain(value);
    }
    return out;
  }
  if (Array.isArray(node)) {
    return node.map(toPlain);
  }
  return node;
}

/** When a field is left out. */
const Skip = {
  /** Never; a missing value takes the field's default. */
  Never: 0,
  /** `Option` that is `None` (missing or `null`). */
  None: 1,
  /** `Option<Value>`: only when missing, since a built `Some(Value::Null)` writes `null`. */
  Missing: 2,
  /** An empty `Vec`, map or `String`. */
  Empty: 3,
  /** A `bool` that is `false`. */
  False: 4,
} as const;
type Skip = (typeof Skip)[keyof typeof Skip];

type Field = readonly [key: string, kind: Kind, skip: Skip, fallback?: unknown];

/** Where a struct's flattened `extensions` go. */
const EXT = "x-";

type Spec = readonly (Field | typeof EXT)[];

function isEmpty(value: unknown): boolean {
  if (value == null || value === "") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  return isObject(value) && Object.values(value).every((item) => item === undefined);
}

function skipped(value: unknown, skip: Skip): boolean {
  switch (skip) {
    case Skip.Never:
      return false;
    case Skip.None:
      return value == null;
    case Skip.Missing:
      return value === undefined;
    case Skip.Empty:
      return isEmpty(value);
    case Skip.False:
      return value == null || value === false;
  }
}

function struct(spec: () => Spec): Kind {
  let fields: Spec | undefined;
  return (value) => {
    if (!isObject(value)) {
      return plain(value);
    }
    fields ??= spec();
    const entries: [string, Node][] = [];
    for (const field of fields) {
      if (field === EXT) {
        for (const key of sortedKeys(value)) {
          if (isExtension(key) && value[key] !== undefined) {
            entries.push([key, plain(value[key])]);
          }
        }
        continue;
      }
      const [key, kind, skip, fallback] = field;
      const given = value[key];
      if (skipped(given, skip)) {
        continue;
      }
      const used = skip === Skip.Never && given == null && field.length > 3 ? fallback : given;
      entries.push([key, used === undefined ? null : kind(used)]);
    }
    return new Ordered(entries);
  };
}

/** A `BTreeMap`: sorted keys. */
function sorted(kind: Kind): Kind {
  return (value) => {
    if (!isObject(value)) {
      return plain(value);
    }
    return new Ordered(
      sortedKeys(value)
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, kind(value[key])]),
    );
  };
}

/** An `IndexMap`: insertion order. */
function inOrder(kind: Kind): Kind {
  return (value) => {
    if (!isObject(value)) {
      return plain(value);
    }
    return new Ordered(
      Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, kind(value[key])]),
    );
  };
}

/** A map with flattened entries, then its own flattened extensions. */
function sortedThenExtensions(kind: Kind): Kind {
  return (value) => {
    if (!isObject(value)) {
      return plain(value);
    }
    const keys = sortedKeys(value).filter((key) => value[key] !== undefined);
    return new Ordered([
      ...keys.filter((key) => !isExtension(key)).map((key): [string, Node] => [key, kind(value[key])]),
      ...keys.filter(isExtension).map((key): [string, Node] => [key, plain(value[key])]),
    ]);
  };
}

function list(kind: Kind): Kind {
  return (value) => (Array.isArray(value) ? value.map((item) => kind(item)) : plain(value));
}

/** `RefOr<T>`: a `$ref` object, or `T`. */
function refOr(kind: Kind): Kind {
  return (value) => (isObject(value) && value.$ref !== undefined ? REF(value) : kind(value));
}

const value: Kind = plain;
const text: Kind = plain;

const REF: Kind = struct(() => [
  ["$ref", text, Skip.Never, ""],
  ["description", text, Skip.Empty],
  ["summary", text, Skip.Empty],
  ["readOnly", value, Skip.None],
  ["writeOnly", value, Skip.None],
  ["default", value, Skip.Missing],
  ["title", text, Skip.None],
]);

const EXTERNAL_DOCS: Kind = struct(() => [
  ["url", text, Skip.Never, ""],
  ["description", text, Skip.Never, null],
  EXT,
]);

const CONTACT: Kind = struct(() => [
  ["name", text, Skip.None],
  ["url", text, Skip.None],
  ["email", text, Skip.None],
  EXT,
]);

const LICENSE: Kind = struct(() => [
  ["name", text, Skip.Never, ""],
  ["url", text, Skip.None],
  ["identifier", text, Skip.None],
  EXT,
]);

const INFO: Kind = struct(() => [
  ["title", text, Skip.Never, ""],
  ["description", text, Skip.None],
  ["termsOfService", text, Skip.None],
  ["contact", CONTACT, Skip.None],
  ["license", LICENSE, Skip.None],
  ["version", text, Skip.Never, ""],
  EXT,
]);

const SERVER_VARIABLE: Kind = struct(() => [
  ["default", text, Skip.Never, ""],
  ["description", text, Skip.None],
  ["enum", value, Skip.None],
  EXT,
]);

const SERVER: Kind = struct(() => [
  ["url", text, Skip.Never, ""],
  ["description", text, Skip.None],
  ["name", text, Skip.None],
  ["variables", sorted(SERVER_VARIABLE), Skip.None],
  EXT,
]);

const TAG: Kind = struct(() => [
  ["name", text, Skip.Never, ""],
  ["summary", text, Skip.None],
  ["description", text, Skip.None],
  ["parent", text, Skip.None],
  ["kind", text, Skip.None],
  ["externalDocs", EXTERNAL_DOCS, Skip.None],
  EXT,
]);

const SECURITY_REQUIREMENT: Kind = sorted(value);

const XML: Kind = struct(() => [
  ["name", text, Skip.None],
  ["namespace", text, Skip.None],
  ["prefix", text, Skip.None],
  ["nodeType", text, Skip.None],
  ["attribute", value, Skip.None],
  ["wrapped", value, Skip.None],
]);

const DISCRIMINATOR: Kind = struct(() => [
  ["propertyName", text, Skip.Never, ""],
  ["mapping", sorted(text), Skip.Empty],
  EXT,
]);

/** `RefOr<Schema>`: the variant is told by the keys only it writes. */
const SCHEMA: Kind = (schema) => {
  if (!isObject(schema)) {
    return plain(schema);
  }
  if (schema.$ref !== undefined) {
    return REF(schema);
  }
  if (schema.oneOf !== undefined) {
    return ONE_OF(schema);
  }
  if (schema.allOf !== undefined) {
    return ALL_OF(schema);
  }
  if (schema.anyOf !== undefined) {
    return ANY_OF(schema);
  }
  if (schema.items !== undefined) {
    return ARRAY(schema);
  }
  return OBJECT(schema);
};

/** `AdditionalProperties` and `ArrayItems`: a schema or a boolean. */
const SCHEMA_OR_BOOL: Kind = (schema) => (typeof schema === "boolean" ? schema : SCHEMA(schema));

const OBJECT: Kind = struct(() => [
  ["type", value, Skip.None],
  ["title", text, Skip.None],
  ["format", text, Skip.None],
  ["description", text, Skip.None],
  ["default", value, Skip.Missing],
  ["enum", value, Skip.None],
  ["required", value, Skip.Empty],
  ["properties", sorted(SCHEMA), Skip.Empty],
  ["additionalProperties", SCHEMA_OR_BOOL, Skip.None],
  ["propertyNames", SCHEMA, Skip.None],
  ["deprecated", value, Skip.None],
  ["example", value, Skip.Missing],
  ["examples", value, Skip.Empty],
  ["writeOnly", value, Skip.None],
  ["readOnly", value, Skip.None],
  ["xml", XML, Skip.None],
  ["multipleOf", NUMBER, Skip.None],
  ["maximum", NUMBER, Skip.None],
  ["minimum", NUMBER, Skip.None],
  ["exclusiveMaximum", NUMBER, Skip.None],
  ["exclusiveMinimum", NUMBER, Skip.None],
  ["maxLength", value, Skip.None],
  ["minLength", value, Skip.None],
  ["pattern", text, Skip.None],
  ["maxProperties", value, Skip.None],
  ["minProperties", value, Skip.None],
  EXT,
  ["contentEncoding", text, Skip.Empty],
  ["contentMediaType", text, Skip.Empty],
  ["contentSchema", SCHEMA, Skip.None],
]);

const ARRAY: Kind = struct(() => [
  ["type", value, Skip.Never, null],
  ["title", text, Skip.None],
  ["items", SCHEMA_OR_BOOL, Skip.Never],
  ["prefixItems", list(SCHEMA), Skip.Empty],
  ["description", text, Skip.None],
  ["deprecated", value, Skip.None],
  ["example", value, Skip.Missing],
  ["examples", value, Skip.Empty],
  ["default", value, Skip.Missing],
  ["maxItems", value, Skip.None],
  ["minItems", value, Skip.None],
  ["uniqueItems", value, Skip.False],
  ["xml", XML, Skip.None],
  ["contentEncoding", text, Skip.Empty],
  ["contentMediaType", text, Skip.Empty],
  ["contentSchema", SCHEMA, Skip.None],
  EXT,
]);

const ONE_OF: Kind = struct(() => [
  ["oneOf", list(SCHEMA), Skip.Never, []],
  ["type", value, Skip.None],
  ["title", text, Skip.None],
  ["description", text, Skip.None],
  ["default", value, Skip.Missing],
  ["example", value, Skip.Missing],
  ["examples", value, Skip.Empty],
  ["discriminator", DISCRIMINATOR, Skip.None],
  EXT,
  ["readOnly", value, Skip.None],
  ["writeOnly", value, Skip.None],
]);

const ALL_OF: Kind = struct(() => [
  ["allOf", list(SCHEMA), Skip.Never, []],
  ["type", value, Skip.None],
  ["title", text, Skip.None],
  ["description", text, Skip.None],
  ["default", value, Skip.Missing],
  ["example", value, Skip.Missing],
  ["examples", value, Skip.Empty],
  ["discriminator", DISCRIMINATOR, Skip.None],
  EXT,
]);

const ANY_OF: Kind = struct(() => [
  ["anyOf", list(SCHEMA), Skip.Never, []],
  ["type", value, Skip.None],
  ["description", text, Skip.None],
  ["default", value, Skip.Missing],
  ["example", value, Skip.Missing],
  ["examples", value, Skip.Empty],
  ["discriminator", DISCRIMINATOR, Skip.None],
  EXT,
]);

const EXAMPLE: Kind = struct(() => [
  ["summary", text, Skip.Empty],
  ["description", text, Skip.Empty],
  ["value", value, Skip.Missing],
  ["dataValue", value, Skip.Missing],
  ["serializedValue", text, Skip.None],
  ["externalValue", text, Skip.Empty],
]);

const ENCODING: Kind = struct(() => [
  ["contentType", text, Skip.None],
  ["headers", sorted(refOr(HEADER)), Skip.Empty],
  ["style", text, Skip.None],
  ["explode", value, Skip.None],
  ["allowReserved", value, Skip.None],
  ["encoding", sorted(ENCODING), Skip.Empty],
  ["prefixEncoding", list(ENCODING), Skip.Empty],
  ["itemEncoding", ENCODING, Skip.None],
  EXT,
]);

const CONTENT: Kind = struct(() => [
  ["schema", SCHEMA, Skip.None],
  ["itemSchema", SCHEMA, Skip.None],
  ["description", text, Skip.None],
  ["example", value, Skip.Missing],
  ["examples", sorted(refOr(EXAMPLE)), Skip.Empty],
  ["encoding", sorted(ENCODING), Skip.Empty],
  ["prefixEncoding", list(ENCODING), Skip.Empty],
  ["itemEncoding", ENCODING, Skip.None],
  EXT,
]);

const HEADER: Kind = struct(() => [
  ["schema", SCHEMA, Skip.None],
  ["description", text, Skip.None],
  ["deprecated", value, Skip.None],
  ["style", text, Skip.None],
  ["explode", value, Skip.None],
  ["example", value, Skip.Missing],
  ["examples", sorted(refOr(EXAMPLE)), Skip.Empty],
  ["content", sorted(refOr(CONTENT)), Skip.Empty],
  EXT,
]);

const LINK: Kind = struct(() => [
  ["operationRef", text, Skip.Empty],
  ["operationId", text, Skip.Empty],
  ["parameters", sorted(value), Skip.Empty],
  ["requestBody", value, Skip.Missing],
  ["description", text, Skip.Empty],
  ["server", SERVER, Skip.None],
  EXT,
]);

const RESPONSE: Kind = struct(() => [
  ["summary", text, Skip.None],
  ["description", text, Skip.Empty],
  ["headers", sorted(refOr(HEADER)), Skip.Empty],
  ["content", inOrder(refOr(CONTENT)), Skip.Empty],
  EXT,
  ["links", sorted(refOr(LINK)), Skip.Empty],
]);

const RESPONSES: Kind = sortedThenExtensions(refOr(RESPONSE));

const REQUEST_BODY: Kind = struct(() => [
  ["description", text, Skip.None],
  ["content", sorted(refOr(CONTENT)), Skip.Never, {}],
  ["required", value, Skip.None],
  EXT,
]);

const PARAMETER: Kind = struct(() => [
  ["name", text, Skip.Never, ""],
  ["in", text, Skip.Never, "path"],
  ["description", text, Skip.None],
  ["required", value, Skip.Never, false],
  ["deprecated", value, Skip.None],
  ["schema", SCHEMA, Skip.None],
  ["content", sorted(refOr(CONTENT)), Skip.Empty],
  ["style", text, Skip.None],
  ["explode", value, Skip.None],
  ["allowReserved", value, Skip.None],
  ["example", value, Skip.Missing],
  EXT,
]);

const OPERATION: Kind = struct(() => [
  ["tags", value, Skip.None],
  ["summary", text, Skip.None],
  ["description", text, Skip.None],
  ["operationId", text, Skip.None],
  ["externalDocs", EXTERNAL_DOCS, Skip.None],
  ["parameters", list(refOr(PARAMETER)), Skip.None],
  ["requestBody", refOr(REQUEST_BODY), Skip.None],
  ["responses", RESPONSES, Skip.Never, {}],
  ["callbacks", sorted(refOr(sorted(refOr(PATH_ITEM)))), Skip.Empty],
  ["deprecated", value, Skip.None],
  ["security", list(SECURITY_REQUIREMENT), Skip.None],
  ["servers", list(SERVER), Skip.None],
  EXT,
]);

const PATH_ITEM: Kind = struct(() => [
  ["$ref", text, Skip.None],
  ["summary", text, Skip.None],
  ["description", text, Skip.None],
  ["servers", list(SERVER), Skip.None],
  ["parameters", list(refOr(PARAMETER)), Skip.None],
  ...METHODS.map((method): Field => [method, OPERATION, Skip.None]),
  ["additionalOperations", sorted(OPERATION), Skip.Empty],
  EXT,
]);

const PATHS: Kind = sortedThenExtensions(PATH_ITEM);

const FLOW_SCOPES: Field = ["scopes", sorted(text), Skip.Never, {}];

/** `Flow`, an untagged enum: told by its URLs. */
const FLOW: Kind = (flow) => {
  if (!isObject(flow)) {
    return plain(flow);
  }
  if (flow.deviceAuthorizationUrl !== undefined) {
    return DEVICE_AUTHORIZATION_FLOW(flow);
  }
  if (flow.authorizationUrl !== undefined) {
    return flow.tokenUrl === undefined ? IMPLICIT_FLOW(flow) : AUTHORIZATION_CODE_FLOW(flow);
  }
  return TOKEN_FLOW(flow);
};

const IMPLICIT_FLOW: Kind = struct(() => [
  ["authorizationUrl", text, Skip.Never, ""],
  ["refreshUrl", text, Skip.None],
  FLOW_SCOPES,
  EXT,
]);

const AUTHORIZATION_CODE_FLOW: Kind = struct(() => [
  ["authorizationUrl", text, Skip.Never, ""],
  ["tokenUrl", text, Skip.Never, ""],
  ["refreshUrl", text, Skip.None],
  FLOW_SCOPES,
  EXT,
]);

const DEVICE_AUTHORIZATION_FLOW: Kind = struct(() => [
  ["deviceAuthorizationUrl", text, Skip.Never, ""],
  ["tokenUrl", text, Skip.Never, ""],
  ["refreshUrl", text, Skip.None],
  FLOW_SCOPES,
  EXT,
]);

/** `Password` and `ClientCredentials`, which write the same fields. */
const TOKEN_FLOW: Kind = struct(() => [
  ["tokenUrl", text, Skip.Never, ""],
  ["refreshUrl", text, Skip.None],
  FLOW_SCOPES,
  EXT,
]);

const SCHEME_TAIL: Spec = [
  ["description", text, Skip.None],
  ["deprecated", value, Skip.None],
  EXT,
];

const SECURITY_SCHEMES: Record<string, Kind> = {
  oauth2: struct(() => [
    ["type", text, Skip.Never],
    ["flows", sorted(FLOW), Skip.Never, {}],
    ["oauth2MetadataUrl", text, Skip.None],
    ...SCHEME_TAIL,
  ]),
  apiKey: struct(() => [
    ["type", text, Skip.Never],
    ["in", text, Skip.Never],
    ["name", text, Skip.Never, ""],
    ...SCHEME_TAIL,
  ]),
  http: struct(() => [
    ["type", text, Skip.Never],
    ["scheme", text, Skip.Never],
    ["bearerFormat", text, Skip.None],
    ...SCHEME_TAIL,
  ]),
  openIdConnect: struct(() => [
    ["type", text, Skip.Never],
    ["openIdConnectUrl", text, Skip.Never, ""],
    ...SCHEME_TAIL,
  ]),
  mutualTLS: struct(() => [["type", text, Skip.Never], ...SCHEME_TAIL]),
};

/** `SecurityScheme`, tagged by `type`. */
const SECURITY_SCHEME: Kind = (scheme) => {
  const kind = isObject(scheme) && typeof scheme.type === "string" ? SECURITY_SCHEMES[scheme.type] : undefined;
  return kind === undefined ? plain(scheme) : kind(scheme);
};

const COMPONENTS: Kind = struct(() => [
  ["schemas", sorted(SCHEMA), Skip.Empty],
  ["responses", sorted(refOr(RESPONSE)), Skip.Empty],
  ["parameters", sorted(refOr(PARAMETER)), Skip.Empty],
  ["examples", sorted(refOr(EXAMPLE)), Skip.Empty],
  ["requestBodies", sorted(refOr(REQUEST_BODY)), Skip.Empty],
  ["headers", sorted(refOr(HEADER)), Skip.Empty],
  ["links", sorted(refOr(LINK)), Skip.Empty],
  ["callbacks", sorted(refOr(sorted(refOr(PATH_ITEM)))), Skip.Empty],
  ["pathItems", sorted(PATH_ITEM), Skip.Empty],
  ["mediaTypes", sorted(refOr(CONTENT)), Skip.Empty],
  ["securitySchemes", sorted(refOr(SECURITY_SCHEME)), Skip.Empty],
  EXT,
]);

const OPENAPI: Kind = struct(() => [
  ["openapi", text, Skip.Never, OPENAPI_VERSION],
  ["info", INFO, Skip.Never, {}],
  ["servers", list(SERVER), Skip.None],
  ["paths", PATHS, Skip.Never, {}],
  ["webhooks", PATHS, Skip.None],
  ["components", COMPONENTS, Skip.None],
  ["security", list(SECURITY_REQUIREMENT), Skip.None],
  ["tags", list(TAG), Skip.None],
  ["externalDocs", EXTERNAL_DOCS, Skip.None],
  ["jsonSchemaDialect", text, Skip.None],
  ["$schema", text, Skip.Empty],
  ["$self", text, Skip.None],
  EXT,
]);
