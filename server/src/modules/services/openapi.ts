//! A service's `OpenAPI` document, cut down to the operations under its prefix with `<id>.` ids.
//! The server merges it into `/api/openapi.json`, where MCP, the CLI and the docs pick it up.
//!
//! Documents are plain JSON values.
//! Numbers may come as core's `F64`, an `f64` serde_json kept from the text (see core's `parseJson`),
//! or as `JSON.rawJSON` integers beyond 2^53.
//! Both forms are kept as they are, so the stored document reads back as serde wrote it.
//!
//! `parse` reproduces `serde_json::from_value::<utoipa::openapi::OpenApi>`.
//! It reads the document as utoipa's types do: accepted and refused inputs, and the variant of each
//! untagged enum serde chooses.
//!
//! Unknown fields are dropped. A refusal says, in our own words, where and why.
//!
//! The result goes to core's `normalizeOpenApi`, which writes it back as utoipa does:
//! defaults, skipped fields, field order and numbers. Core's `mergeOpenApi` merges it into `/api/openapi.json`.

import { z } from "zod";

import {
  bool,
  compareUtf8,
  F64,
  fromValue as coreFromValue,
  numberOf,
  type OpenApi,
  openapi as coreOpenApi,
  SerdeError,
  sortKeys,
  string,
  usize,
} from "../../core/index.ts";

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"] as const;
const SHAPED_BY = ["type", "$ref", "oneOf", "allOf", "anyOf"] as const;

/** The kept document, the ids of its operations and what was left out. */
export interface Filtered {
  doc: Record<string, unknown>;
  operations: string[];
  dropped: string[];
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof F64) &&
    !JSON.isRawJSON(value)
  );
}

/** `Value::get(key)`: a field of an object, else nothing. */
function get(value: unknown, key: string): unknown {
  return isObject(value) ? value[key] : undefined;
}

/**
 * Keeps the operations under `/api/v1/<id>` whose `operationId` starts with `<id>.` and tags them `<id>`.
 * Their own security requirements go, since the server signs the caller in.
 * Every component becomes `<id>.<name>`, so documents of different modules never collide.
 */
export function filter(docIn: unknown, id: string, name: string, version: string): Filtered {
  const doc = sortKeys(docIn);
  const prefix = `/api/v1/${id}`;
  const own = `${id}.`;
  const paths: JsonObject = {};
  const operations: string[] = [];
  const dropped: string[] = [];
  const items = get(doc, "paths");
  const pathItems = isObject(items) ? items : {};
  // serde_json's map order (byte order), also for keys JavaScript would enumerate first (`"0"`, `"10"`).
  for (const path of Object.keys(pathItems).toSorted(compareUtf8)) {
    const item = pathItems[path];
    if (path !== prefix && !path.startsWith(`${prefix}/`)) {
      dropped.push(path);
      continue;
    }
    const kept: JsonObject = {};
    const shared = get(item, "parameters");
    if (shared !== undefined) {
      kept.parameters = sortKeys(shared);
    }
    for (const method of METHODS) {
      const op = get(item, method);
      if (op === undefined) {
        continue;
      }
      const opId = get(op, "operationId");
      if (typeof opId === "string" && isObject(op) && opId.startsWith(own)) {
        const object = sortKeys(op) as JsonObject;
        delete object.security;
        object.tags = [id];
        kept[method] = object;
        operations.push(opId);
      } else {
        dropped.push(`${method.toUpperCase()} ${path}`);
      }
    }
    if (Object.keys(kept).some((key) => key !== "parameters")) {
      paths[path] = kept;
    }
  }
  const components: JsonObject = {};
  const given = get(doc, "components");
  if (isObject(given)) {
    for (const [kind, entries] of Object.entries(given)) {
      if (kind !== "securitySchemes") {
        components[kind] = renamedKeys(entries, id);
      }
    }
  }
  const out: JsonObject = {
    openapi: "3.1.0",
    info: { title: name, version },
    paths,
    tags: [{ name: id, description: name }],
  };
  if (Object.keys(components).length > 0) {
    out.components = components;
  }
  renameRefs(out, id);
  typeSchemas(out);
  operations.sort(compareUtf8);
  return { doc: sortKeys(out) as JsonObject, operations, dropped };
}

function renamedKeys(entries: unknown, id: string): unknown {
  if (!isObject(entries)) {
    return entries;
  }
  const out: JsonObject = {};
  for (const [name, value] of Object.entries(entries)) {
    out[`${id}.${name}`] = value;
  }
  return out;
}

function renameRefs(value: unknown, id: string): void {
  if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === "$ref" && typeof item === "string") {
        if (item.startsWith("#/components/")) {
          const rest = item.slice("#/components/".length);
          const slash = rest.indexOf("/");
          if (slash >= 0) {
            value[key] = `#/components/${rest.slice(0, slash)}/${id}.${rest.slice(slash + 1)}`;
          }
        }
      } else {
        renameRefs(item, id);
      }
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      renameRefs(item, id);
    }
  }
}

/** Finds the schemas of a document: under `schema` keys and in `components.schemas`. */
function typeSchemas(value: unknown): void {
  if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === "schema") {
        anyValue(item);
      } else if (key === "schemas") {
        eachValue(item, anyValue);
      } else if (key !== "example" && key !== "examples") {
        typeSchemas(item);
      }
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      typeSchemas(item);
    }
  }
}

/**
 * A schema with no `type`, `$ref` or combinator, such as `{}`, accepts any value. The server's
 * `OpenAPI` type cannot read it until it says `"type": null`, which it writes back as `{}`.
 */
function anyValue(schema: unknown): void {
  if (!isObject(schema)) {
    return;
  }
  if (!SHAPED_BY.some((key) => Object.hasOwn(schema, key))) {
    schema.type = null;
  }
  for (const [key, item] of Object.entries(schema)) {
    switch (key) {
      case "items":
      case "additionalProperties":
      case "not":
      case "contains":
      case "propertyNames":
        anyValue(item);
        break;
      case "properties":
      case "patternProperties":
      case "$defs":
        eachValue(item, anyValue);
        break;
      case "oneOf":
      case "allOf":
      case "anyOf":
      case "prefixItems":
        if (Array.isArray(item)) {
          for (const entry of item) {
            anyValue(entry);
          }
        }
        break;
      default:
        break;
    }
  }
}

function eachValue(value: unknown, apply: (item: unknown) => void): void {
  if (isObject(value)) {
    for (const item of Object.values(value)) {
      apply(item);
    }
  }
}

/**
 * The kept document as the server's `OpenAPI` type (`serde_json::from_value`: the check is here, the round trip
 * through utoipa's types is core's `normalizeOpenApi`), or why it cannot be read.
 */
export function parse(doc: unknown): { ok: true; value: OpenApi } | { ok: false; error: string } {
  try {
    return { ok: true, value: coreOpenApi.normalizeOpenApi(OPENAPI(doc) as OpenApi) };
  } catch (error) {
    if (error instanceof SerdeError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
}

// utoipa's types as serde reads and writes them

/**
 * Reads a value as the Rust type does. It returns the value it holds (`undefined` is `None`),
 * shaped for core's `normalizeOpenApi` to write as utoipa does.
 * It throws `SerdeError` for failures, or `DocError` for our own refusals.
 */
type Kind = (value: unknown) => unknown;

/**
 * Why a document does not fit, in our own words, and where: the keys and indices from the document's root
 * (`paths./api/v1/x/a.get.responses`). Its message is `<where>: <why>` (just `<why>` at the root).
 */
class DocError extends SerdeError {
  readonly reason: string;
  readonly at: readonly string[];

  constructor(reason: string, at: readonly string[] = []) {
    const where = pathOf(at);
    super(where === "" ? reason : `${where}: ${reason}`, "data", where);
    this.reason = reason;
    this.at = at;
  }
}

function pathOf(at: readonly string[]): string {
  return at.reduce((path, part) => (part.startsWith("[") || path === "" ? path + part : `${path}.${part}`), "");
}

/**
 * Reads `value` under the key or index `part`: a refusal inside names `part` in its path. A refusal of core's serde
 * layer keeps core's text as the reason.
 */
function within(part: string, kind: Kind, value: unknown): unknown {
  try {
    return kind(value);
  } catch (error) {
    if (error instanceof DocError) {
      throw new DocError(error.reason, [part, ...error.at]);
    }
    if (error instanceof SerdeError) {
      throw new DocError(error.message, [part]);
    }
    throw error;
  }
}

/** What a JSON value is, in a refusal. */
function shape(value: unknown): string {
  if (numberOf(value) !== undefined) return "a number";
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return "a bool";
  if (typeof value === "string") return "a string";
  return Array.isArray(value) ? "an array" : "an object";
}

const wrongType = (value: unknown, expected: string): DocError =>
  new DocError(`must be ${expected}, not ${shape(value)}`);

/** A type core's serde layer reads: `fromValue` checks the value, which is kept as it is. */
function checked(schema: z.ZodType): Kind {
  return (value) => {
    coreFromValue(schema, value);
    return value;
  };
}

/** `String`. */
const STR: Kind = checked(string());
/** `bool`. */
const BOOL: Kind = checked(bool());
/** `usize`. */
const USIZE: Kind = checked(usize());
/** `serde_json::Value`. */
const VALUE: Kind = (value) => value;
const SEQUENCE = checked(z.array(z.unknown()));
const MAP = checked(z.record(z.string(), z.unknown()));

/** `Deprecated` and `Required`: a JSON bool. */
const FLAG: Kind = (value) => {
  if (typeof value !== "boolean") {
    throw wrongType(value, "a bool");
  }
  return value;
};

/** `utoipa::Number`: any JSON number (core writes a whole `f64` as an integer, as utoipa does). */
const NUMBER: Kind = (value) => {
  if (numberOf(value) === undefined) {
    throw untagged("Number");
  }
  return value;
};

/** `OpenApiVersion`: `3.1.x` or `3.2.x`, written `3.1.0` or `3.2.0`. */
const VERSION: Kind = (value) => {
  if (typeof value !== "string") {
    throw wrongType(value, "an OpenAPI version string");
  }
  const version = value
    .split(".")
    .map(parseI8)
    .filter((n): n is number => n !== null);
  if (version.length === 3 && version[0] === 3 && version[1] === 1) {
    return "3.1.0";
  }
  if (version.length === 3 && version[0] === 3 && version[1] === 2) {
    return "3.2.0";
  }
  throw new DocError("must be OpenAPI version 3.1.x or 3.2.x");
};

/** `str::parse::<i8>`. */
function parseI8(text: string): number | null {
  if (!/^[+-]?[0-9]+$/.test(text)) {
    return null;
  }
  const n = Number(text);
  return n >= -128 && n <= 127 ? n : null;
}

function untagged(name: string): DocError {
  return new DocError(`does not fit any form of ${name}`);
}

/** A `#[serde(untagged)]` enum: the first variant that reads. */
function untaggedEnum(name: string, variants: () => readonly Kind[]): Kind {
  return (value) => {
    for (const variant of variants()) {
      try {
        return variant(value);
      } catch (error) {
        if (!(error instanceof SerdeError)) {
          throw error;
        }
      }
    }
    throw untagged(name);
  };
}

/** An enum of unit variants (`"name"` or `{"name": null}`), read by core's serde layer: the variant. */
function unitEnum(variants: readonly [string, ...string[]]): Kind {
  const schema = z.enum(variants);
  return (value) => coreFromValue(schema, value);
}

/** `Option<T>`: `null` is `None`. */
function opt(kind: Kind): Kind {
  return (value) => (value === null || value === undefined ? undefined : kind(value));
}

/** `Vec<T>`. */
function vec(kind: Kind): Kind {
  return (value) => (SEQUENCE(value) as unknown[]).map((item, i) => within(`[${i}]`, kind, item));
}

/** `BTreeMap<String, T>`. `Value` also gives `IndexMap` and `HashMap` sorted keys. */
function map(kind: Kind): Kind {
  return (value) => {
    const entries = MAP(value) as JsonObject;
    const out: JsonObject = {};
    for (const key of Object.keys(entries).toSorted(compareUtf8)) {
      out[key] = within(key, kind, entries[key]);
    }
    return out;
  };
}

/** What a missing field is: an error, `None`, or the field's `#[serde(default)]` (written by core). */
type Missing = "required" | "option" | "default";

type Field = readonly [key: string, kind: Kind, missing: Missing];

/** Where a struct's flattened `extensions` go. */
const EXT = "x-";
/** Where a struct's flattened map (`Paths`, `Responses`, `SecurityRequirement`) goes. */
const FLAT = "*";

type Spec = readonly (Field | typeof EXT | readonly [typeof FLAT, Kind])[];

/**
 * A derived struct. Structs with `flatten` extensions read only from a map.
 * Other structs also read from an array, field by field.
 * The result holds fields present in the input, unchanged `x-` extensions, and flattened entries.
 */
function struct(name: string, spec: () => Spec): Kind {
  let fields: Spec | undefined;
  return (value) => {
    fields ??= spec();
    const flatten = fields.some((field) => field === EXT || field[0] === FLAT);
    const named = fields.filter((field): field is Field => field !== EXT && field[0] !== FLAT);
    const out: JsonObject = {};
    if (Array.isArray(value) && !flatten) {
      for (const [i, [key, kind, missing]] of named.entries()) {
        if (i < value.length) {
          out[key] = within(`[${i}]`, kind, value[i]);
        } else if (missing !== "default") {
          throw new DocError(`${name} as an array has ${value.length} elements, needs at least ${i + 1}`);
        }
      }
      if (value.length > named.length) {
        throw new DocError(`${name} as an array has ${value.length} elements, at most ${named.length}`);
      }
      return out;
    }
    if (!isObject(value)) {
      throw wrongType(value, `an object (${name})`);
    }
    const rest: [string, unknown][] = [];
    for (const key of Object.keys(value).toSorted(compareUtf8)) {
      const field = named.find((f) => f[0] === key);
      if (field === undefined) {
        rest.push([key, value[key]]);
      } else {
        out[key] = within(key, field[1], value[key]);
      }
    }
    for (const [key, , missing] of named) {
      if (missing === "required" && !Object.hasOwn(out, key)) {
        throw new DocError(`${name} needs the field ${key}`);
      }
    }
    for (const field of fields) {
      if (field !== EXT && field[0] === FLAT) {
        for (const [key, item] of rest) {
          out[key] = within(key, field[1], item);
        }
      }
    }
    if (fields.includes(EXT)) {
      for (const [key, item] of rest) {
        if (key.startsWith("x-")) {
          out[key] = item;
        }
      }
    }
    return out;
  };
}

const lazy =
  (kind: () => Kind): Kind =>
  (value) =>
    kind()(value);

/** `RefOr<T>`: a `Ref` when it reads as one, else `T`. */
function refOr(kind: () => Kind): Kind {
  return untaggedEnum("RefOr", () => [REF, kind()]);
}

const none = "option" as const;
const required = "required" as const;
const fallback = "default" as const;

const REF: Kind = struct("Ref", () => [
  ["$ref", STR, required],
  ["description", STR, fallback],
  ["summary", STR, fallback],
  ["readOnly", opt(BOOL), none],
  ["writeOnly", opt(BOOL), none],
  ["default", opt(VALUE), none],
  ["title", opt(STR), none],
]);

const EXTERNAL_DOCS: Kind = struct("ExternalDocs", () => [
  ["url", STR, required],
  ["description", opt(STR), none],
  EXT,
]);

const CONTACT: Kind = struct("Contact", () => [
  ["name", opt(STR), none],
  ["url", opt(STR), none],
  ["email", opt(STR), none],
  EXT,
]);

const LICENSE: Kind = struct("License", () => [
  ["name", STR, required],
  ["url", opt(STR), none],
  ["identifier", opt(STR), none],
  EXT,
]);

const INFO: Kind = struct("Info", () => [
  ["title", STR, required],
  ["description", opt(STR), none],
  ["termsOfService", opt(STR), none],
  ["contact", opt(CONTACT), none],
  ["license", opt(LICENSE), none],
  ["version", STR, required],
  EXT,
]);

const SERVER_VARIABLE: Kind = struct("ServerVariable", () => [
  ["default", STR, required],
  ["description", opt(STR), none],
  ["enum", opt(vec(STR)), none],
  EXT,
]);

const SERVER: Kind = struct("Server", () => [
  ["url", STR, required],
  ["description", opt(STR), none],
  ["name", opt(STR), none],
  ["variables", opt(map(SERVER_VARIABLE)), none],
  EXT,
]);

const TAG: Kind = struct("Tag", () => [
  ["name", STR, required],
  ["summary", opt(STR), none],
  ["description", opt(STR), none],
  ["parent", opt(STR), none],
  ["kind", opt(STR), none],
  ["externalDocs", opt(EXTERNAL_DOCS), none],
  EXT,
]);

const SECURITY_REQUIREMENT: Kind = struct("SecurityRequirement", () => [[FLAT, vec(STR)]]);

const XML: Kind = struct("Xml", () => [
  ["name", opt(STR), none],
  ["namespace", opt(STR), none],
  ["prefix", opt(STR), none],
  ["nodeType", opt(STR), none],
  ["attribute", opt(BOOL), none],
  ["wrapped", opt(BOOL), none],
]);

const DISCRIMINATOR: Kind = struct("Discriminator", () => [
  ["propertyName", STR, required],
  ["mapping", map(STR), fallback],
  EXT,
]);

const TYPE = unitEnum(["object", "string", "integer", "number", "boolean", "array", "null"]);

/** `SchemaType`: a type, a list of types, or `null` for any value. */
const SCHEMA_TYPE: Kind = untaggedEnum("SchemaType", () => [
  TYPE,
  vec(TYPE),
  (value) => {
    if (value !== null) {
      throw untagged("SchemaType");
    }
    return null;
  },
]);

const KNOWN_FORMAT = unitEnum([
  "int32",
  "int64",
  "float",
  "double",
  "byte",
  "binary",
  "time",
  "date",
  "date-time",
  "duration",
  "password",
  "uuid",
  "email",
  "idn-email",
  "hostname",
  "idn-hostname",
  "ipv4",
  "ipv6",
  "uri-template",
  "json-pointer",
  "relative-json-pointer",
  "regex",
]);

const SCHEMA_FORMAT: Kind = untaggedEnum("SchemaFormat", () => [KNOWN_FORMAT, STR]);

/** `Schema`: the first of `Array`, `Object`, `OneOf`, `AllOf`, `AnyOf` that reads. */
const SCHEMA: Kind = untaggedEnum("Schema", () => [ARRAY, OBJECT, ONE_OF, ALL_OF, ANY_OF]);

const REF_OR_SCHEMA: Kind = refOr(() => SCHEMA);

const ADDITIONAL_PROPERTIES: Kind = untaggedEnum("AdditionalProperties", () => [REF_OR_SCHEMA, BOOL]);

/** `ArrayItems::False`: only `false` reads. */
const ITEMS_FALSE: Kind = (value) => {
  if (value === false) {
    return false;
  }
  if (value === true) {
    throw new DocError("must be false, not true");
  }
  throw wrongType(value, "false");
};

const ARRAY_ITEMS: Kind = untaggedEnum("ArrayItems", () => [REF_OR_SCHEMA, ITEMS_FALSE]);

const OBJECT: Kind = struct("Object", () => [
  ["type", SCHEMA_TYPE, required],
  ["title", opt(STR), none],
  ["format", opt(SCHEMA_FORMAT), none],
  ["description", opt(STR), none],
  ["default", opt(VALUE), none],
  ["enum", opt(vec(VALUE)), none],
  ["required", vec(STR), fallback],
  ["properties", map(REF_OR_SCHEMA), fallback],
  ["additionalProperties", opt(ADDITIONAL_PROPERTIES), none],
  ["propertyNames", opt(SCHEMA), none],
  ["deprecated", opt(FLAG), none],
  ["example", opt(VALUE), none],
  ["examples", vec(VALUE), fallback],
  ["writeOnly", opt(BOOL), none],
  ["readOnly", opt(BOOL), none],
  ["xml", opt(XML), none],
  ["multipleOf", opt(NUMBER), none],
  ["maximum", opt(NUMBER), none],
  ["minimum", opt(NUMBER), none],
  ["exclusiveMaximum", opt(NUMBER), none],
  ["exclusiveMinimum", opt(NUMBER), none],
  ["maxLength", opt(USIZE), none],
  ["minLength", opt(USIZE), none],
  ["pattern", opt(STR), none],
  ["maxProperties", opt(USIZE), none],
  ["minProperties", opt(USIZE), none],
  EXT,
  ["contentEncoding", STR, fallback],
  ["contentMediaType", STR, fallback],
  ["contentSchema", opt(REF_OR_SCHEMA), none],
]);

const ARRAY: Kind = struct("Array", () => [
  ["type", SCHEMA_TYPE, required],
  ["title", opt(STR), none],
  ["items", ARRAY_ITEMS, required],
  ["prefixItems", vec(SCHEMA), fallback],
  ["description", opt(STR), none],
  ["deprecated", opt(FLAG), none],
  ["example", opt(VALUE), none],
  ["examples", vec(VALUE), fallback],
  ["default", opt(VALUE), none],
  ["maxItems", opt(USIZE), none],
  ["minItems", opt(USIZE), none],
  ["uniqueItems", BOOL, fallback],
  ["xml", opt(XML), none],
  ["contentEncoding", STR, fallback],
  ["contentMediaType", STR, fallback],
  ["contentSchema", opt(REF_OR_SCHEMA), none],
  EXT,
]);

const ONE_OF: Kind = struct("OneOf", () => [
  ["oneOf", vec(REF_OR_SCHEMA), required],
  ["type", SCHEMA_TYPE, fallback],
  ["title", opt(STR), none],
  ["description", opt(STR), none],
  ["default", opt(VALUE), none],
  ["example", opt(VALUE), none],
  ["examples", vec(VALUE), fallback],
  ["discriminator", opt(DISCRIMINATOR), none],
  EXT,
  ["readOnly", opt(BOOL), none],
  ["writeOnly", opt(BOOL), none],
]);

const ALL_OF: Kind = struct("AllOf", () => [
  ["allOf", vec(REF_OR_SCHEMA), required],
  ["type", SCHEMA_TYPE, fallback],
  ["title", opt(STR), none],
  ["description", opt(STR), none],
  ["default", opt(VALUE), none],
  ["example", opt(VALUE), none],
  ["examples", vec(VALUE), fallback],
  ["discriminator", opt(DISCRIMINATOR), none],
  EXT,
]);

const ANY_OF: Kind = struct("AnyOf", () => [
  ["anyOf", vec(REF_OR_SCHEMA), required],
  ["type", SCHEMA_TYPE, fallback],
  ["description", opt(STR), none],
  ["default", opt(VALUE), none],
  ["example", opt(VALUE), none],
  ["examples", vec(VALUE), fallback],
  ["discriminator", opt(DISCRIMINATOR), none],
  EXT,
]);

const PARAMETER_IN = unitEnum(["query", "path", "header", "cookie", "querystring"]);
const PARAMETER_STYLE = unitEnum([
  "matrix",
  "label",
  "form",
  "simple",
  "spaceDelimited",
  "pipeDelimited",
  "deepObject",
  "cookie",
]);

const EXAMPLE: Kind = struct("Example", () => [
  ["summary", STR, fallback],
  ["description", STR, fallback],
  ["value", opt(VALUE), none],
  ["dataValue", opt(VALUE), none],
  ["serializedValue", opt(STR), none],
  ["externalValue", STR, fallback],
]);

const ENCODING: Kind = struct("Encoding", () => [
  ["contentType", opt(STR), none],
  ["headers", map(refOr(() => HEADER)), required],
  ["style", opt(PARAMETER_STYLE), none],
  ["explode", opt(BOOL), none],
  ["allowReserved", opt(BOOL), none],
  ["encoding", map(lazy(() => ENCODING)), fallback],
  ["prefixEncoding", vec(lazy(() => ENCODING)), fallback],
  ["itemEncoding", opt(lazy(() => ENCODING)), none],
  EXT,
]);

const CONTENT: Kind = struct("Content", () => [
  ["schema", opt(REF_OR_SCHEMA), none],
  ["itemSchema", opt(REF_OR_SCHEMA), none],
  ["description", opt(STR), none],
  ["example", opt(VALUE), none],
  ["examples", map(refOr(() => EXAMPLE)), fallback],
  ["encoding", map(ENCODING), fallback],
  ["prefixEncoding", vec(ENCODING), fallback],
  ["itemEncoding", opt(ENCODING), none],
  EXT,
]);

const HEADER: Kind = struct("Header", () => [
  ["schema", opt(REF_OR_SCHEMA), none],
  ["description", opt(STR), none],
  ["deprecated", opt(FLAG), none],
  ["style", opt(PARAMETER_STYLE), none],
  ["explode", opt(BOOL), none],
  ["example", opt(VALUE), none],
  ["examples", map(refOr(() => EXAMPLE)), fallback],
  ["content", map(refOr(() => CONTENT)), fallback],
  EXT,
]);

const LINK: Kind = struct("Link", () => [
  ["operationRef", STR, fallback],
  ["operationId", STR, fallback],
  ["parameters", map(VALUE), required],
  ["requestBody", opt(VALUE), none],
  ["description", STR, fallback],
  ["server", opt(SERVER), none],
  EXT,
]);

const RESPONSE: Kind = struct("Response", () => [
  ["summary", opt(STR), none],
  ["description", STR, fallback],
  ["headers", map(refOr(() => HEADER)), fallback],
  ["content", map(refOr(() => CONTENT)), fallback],
  EXT,
  ["links", map(refOr(() => LINK)), fallback],
]);

/** `Responses`: every entry, `x-` ones too, is a response; the `x-` ones are also extensions. */
const RESPONSES: Kind = struct("Responses", () => [[FLAT, refOr(() => RESPONSE)], EXT]);

const REQUEST_BODY: Kind = struct("RequestBody", () => [
  ["description", opt(STR), none],
  ["content", map(refOr(() => CONTENT)), required],
  ["required", opt(FLAG), none],
  EXT,
]);

const PARAMETER: Kind = struct("Parameter", () => [
  ["name", STR, required],
  ["in", PARAMETER_IN, required],
  ["description", opt(STR), none],
  ["required", FLAG, required],
  ["deprecated", opt(FLAG), none],
  ["schema", opt(REF_OR_SCHEMA), none],
  ["content", map(refOr(() => CONTENT)), fallback],
  ["style", opt(PARAMETER_STYLE), none],
  ["explode", opt(BOOL), none],
  ["allowReserved", opt(BOOL), none],
  ["example", opt(VALUE), none],
  EXT,
]);

/** `Callback`: path to `RefOr<PathItem>`. */
const CALLBACK: Kind = map(refOr(() => PATH_ITEM));

const OPERATION: Kind = struct("Operation", () => [
  ["tags", opt(vec(STR)), none],
  ["summary", opt(STR), none],
  ["description", opt(STR), none],
  ["operationId", opt(STR), none],
  ["externalDocs", opt(EXTERNAL_DOCS), none],
  ["parameters", opt(vec(refOr(() => PARAMETER))), none],
  ["requestBody", opt(refOr(() => REQUEST_BODY)), none],
  ["responses", RESPONSES, required],
  ["callbacks", map(refOr(() => CALLBACK)), fallback],
  ["deprecated", opt(FLAG), none],
  ["security", opt(vec(SECURITY_REQUIREMENT)), none],
  ["servers", opt(vec(SERVER)), none],
  EXT,
]);

const PATH_ITEM: Kind = struct("PathItem", () => [
  ["$ref", opt(STR), none],
  ["summary", opt(STR), none],
  ["description", opt(STR), none],
  ["servers", opt(vec(SERVER)), none],
  ["parameters", opt(vec(refOr(() => PARAMETER))), none],
  ["get", opt(OPERATION), none],
  ["put", opt(OPERATION), none],
  ["post", opt(OPERATION), none],
  ["delete", opt(OPERATION), none],
  ["options", opt(OPERATION), none],
  ["head", opt(OPERATION), none],
  ["patch", opt(OPERATION), none],
  ["trace", opt(OPERATION), none],
  ["query", opt(OPERATION), none],
  ["additionalOperations", map(OPERATION), fallback],
  EXT,
]);

/** `Paths`: every entry, `x-` ones too, is a path item; the `x-` ones are also extensions. */
const PATHS: Kind = struct("Paths", () => [[FLAT, PATH_ITEM], EXT]);

/**
 * `SecurityScheme` (internally tagged by `type`) is kept as it is.
 * `filter` drops `securitySchemes`, so a service document never carries one.
 */
const SECURITY_SCHEME: Kind = VALUE;

const COMPONENTS: Kind = struct("Components", () => [
  ["schemas", map(REF_OR_SCHEMA), fallback],
  ["responses", map(refOr(() => RESPONSE)), fallback],
  ["parameters", map(refOr(() => PARAMETER)), fallback],
  ["examples", map(refOr(() => EXAMPLE)), fallback],
  ["requestBodies", map(refOr(() => REQUEST_BODY)), fallback],
  ["headers", map(refOr(() => HEADER)), fallback],
  ["links", map(refOr(() => LINK)), fallback],
  ["callbacks", map(refOr(() => CALLBACK)), fallback],
  ["pathItems", map(PATH_ITEM), fallback],
  ["mediaTypes", map(refOr(() => CONTENT)), fallback],
  ["securitySchemes", map(refOr(() => SECURITY_SCHEME)), fallback],
  EXT,
]);

const OPENAPI: Kind = struct("OpenApi", () => [
  ["openapi", VERSION, required],
  ["info", INFO, required],
  ["servers", opt(vec(SERVER)), none],
  ["paths", PATHS, required],
  ["webhooks", opt(PATHS), none],
  ["components", opt(COMPONENTS), none],
  ["security", opt(vec(SECURITY_REQUIREMENT)), none],
  ["tags", opt(vec(TAG)), none],
  ["externalDocs", opt(EXTERNAL_DOCS), none],
  ["jsonSchemaDialect", opt(STR), none],
  ["$schema", STR, fallback],
  ["$self", opt(STR), none],
  EXT,
]);
