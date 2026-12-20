//! A module's OpenAPI fragment generated from the zod schemas that validate its requests, so the documents
//! cannot drift from the code. Modules register schemas and operations on an [`OpenApiRegistry`] and return
//! `moduleOpenApi(registry, …)` from `spec().openapi`; the result serializes to the bytes utoipa wrote.
//! Importing core extends zod once with `.openapi(…)`, so modules import `z` from "zod" as usual.

import {
  extendZodWithOpenApi,
  OpenAPIRegistry,
  OpenApiGeneratorV31,
  type ResponseConfig,
  type RouteConfig,
  type ZodOpenAPIMetadata,
  zodToOpenAPIRegistry,
} from "@asteasolutions/zod-to-openapi";
import { z } from "zod";

import { copyOpenApi, type Info, type License, normalizeOpenApi, OPENAPI_VERSION, type OpenApi, type Tag } from "./openapi.ts";
import { VERSION } from "./version.ts";

declare module "openapi3-ts/oas30" {
  /** utoipa wrote `propertyNames` for a map's keys; zod's metadata type takes the keys OpenAPI 3.0 and 3.1 share. */
  interface SchemaObject {
    propertyNames?: SchemaObject | { $ref: string };
  }
}

/** Marks the `.openapi` wrapper, so loading this module twice wraps it once. */
const KEEPS_SERDE = Symbol.for("omz.openapi.keepsSerde");

/** The generator's own metadata key, which holds a schema's component name (`refId`). */
const INTERNAL = "_internal";

/** The key that carries a builder's Rust type through the generator, under wrappers that have serde meta. */
const SERDE_TYPE = "serdeType";

extendZodWithOpenApi(z);
keepSerdeMetaThroughOpenapi();
exposeSerdeTypes();

/**
 * The generator merges metadata from inner to outer schemas.
 * An outer serde wrapper would then hide the inner builder's `serde.type`.
 * Two such wrappers are `serde(u16().optional(), { default: true })`
 * and `serde(datetime().nullish(), { doubleOption: true })`.
 * Each schema's Rust type therefore goes under a key of its own, and a wrapper replaces that key only
 * when the wrapper names some other Rust type.
 */
function exposeSerdeTypes(): void {
  if (Reflect.get(zodToOpenAPIRegistry, KEEPS_SERDE) === true) {
    return;
  }
  const get = zodToOpenAPIRegistry.get.bind(zodToOpenAPIRegistry);
  zodToOpenAPIRegistry.get = (schema) => {
    const own = get(schema);
    const meta = (schema as unknown as z.ZodType).meta() as { serde?: { type?: unknown } } | undefined;
    const type = meta?.serde?.type;
    return typeof type === "string" ? { ...own, [SERDE_TYPE]: type } : own;
  };
  Reflect.set(zodToOpenAPIRegistry, KEEPS_SERDE, true);
}

/**
 * `.openapi(…)` creates a schema without zod's parent link.
 * Core builders attach serde metadata with `.meta({ serde })`.
 * zod's `.describe`, `.nullable`, `.optional`, and `.default` methods preserve metadata.
 * The generated schema would otherwise lose serde metadata, so serde could not read `u64Exact().openapi({ … })` as `u64`.
 * The wrapper copies the source schema's serde metadata onto the result.
 * The generator also carries serde metadata in its own registry.
 */
function keepSerdeMetaThroughOpenapi(): void {
  const proto = z.ZodType.prototype as unknown as { openapi: (...args: unknown[]) => z.ZodType };
  const openapi = proto.openapi;
  if (Reflect.get(openapi, KEEPS_SERDE) === true) {
    return;
  }
  const wrapped = function (this: z.ZodType, ...args: unknown[]): z.ZodType {
    const result = openapi.apply(this, args);
    const serde = (this.meta() as { serde?: unknown } | undefined)?.serde;
    if (serde !== undefined && result !== this && (result.meta() as { serde?: unknown } | undefined)?.serde === undefined) {
      z.globalRegistry.add(result, { serde });
    }
    return result;
  };
  Reflect.set(wrapped, KEEPS_SERDE, true);
  proto.openapi = wrapped;
}

/** The schemas and operations of one module's document. */
export { OpenAPIRegistry as OpenApiRegistry };
export type { ResponseConfig, RouteConfig, ZodOpenAPIMetadata };

/** The license every module's `Cargo.toml` named, which utoipa copied into `info`. */
export const MODULE_LICENSE: License = { name: "Apache-2.0", identifier: "Apache-2.0" };

/** What a module's document says about itself besides its operations and schemas. */
export interface ModuleDocInfo {
  /** The crate name utoipa used, such as `omz-tasks`. */
  title: string;
  description?: string;
  /** [`MODULE_LICENSE`] when left out; `null` writes none. */
  license?: License | null;
  /** The server's [`VERSION`] when left out. */
  version?: string;
  /** The document's tags, in order; left out, the document has no `tags`. */
  tags?: Tag[];
}

/** The last document made from each registry: generating one takes milliseconds, a copy microseconds. */
const generated = new WeakMap<OpenAPIRegistry, { key: string; count: number; doc: OpenApi }>();

/**
 * The module's fragment: every operation and schema in `registry`, generated (OpenAPI 3.1, unions as
 * `oneOf`, components sorted), shaped as utoipa wrote it and normalized to utoipa's key order. Each call
 * returns a copy of its own; the registry is generated again only after it changed.
 */
export function moduleOpenApi(registry: OpenAPIRegistry, doc: ModuleDocInfo): OpenApi {
  const key = JSON.stringify(doc);
  const count = registry.definitions.length;
  const cached = generated.get(registry);
  if (cached !== undefined && cached.key === key && cached.count === count) {
    return copyOpenApi(cached.doc);
  }
  const fresh = generate(registry, doc);
  generated.set(registry, { key, count, doc: fresh });
  return copyOpenApi(fresh);
}

/**
 * Names `schema` in its document, as utoipa did for a type with `ToSchema`.
 * Schemas that embed it use a `$ref` to component `name`, which `registry` lists.
 * Unlike `registry.register`, naming updates the original schema instead of a copy, so handlers validate its serde metadata.
 * Names live on schemas and apply in every registry.
 * Returns `schema`.
 */
export function named<S extends z.ZodType>(registry: OpenAPIRegistry, name: string, schema: S): S {
  const own = { ...zodToOpenAPIRegistry.get(schema) };
  delete own[SERDE_TYPE];
  zodToOpenAPIRegistry.add(schema, { ...own, [INTERNAL]: { ...own[INTERNAL], refId: name } });
  registry.register(name, schema);
  return schema;
}

type GeneratorConfig = Parameters<OpenApiGeneratorV31["generateDocument"]>[0];

function generate(registry: OpenAPIRegistry, doc: ModuleDocInfo): OpenApi {
  const info: Info = { title: doc.title, version: doc.version ?? VERSION };
  if (doc.description !== undefined) {
    info.description = doc.description;
  }
  const license = doc.license === undefined ? MODULE_LICENSE : doc.license;
  if (license !== null) {
    info.license = { ...license };
  }
  const generator = new OpenApiGeneratorV31(registry.definitions, {
    unionPreferredType: "oneOf",
    sortComponents: "alphabetically",
  });
  const output = generator.generateDocument({
    openapi: OPENAPI_VERSION,
    info,
    // Plain JSON either way; our `Tag` allows a `null` external docs description, the generator's does not.
    ...(doc.tags === undefined ? {} : { tags: doc.tags.map((tag) => ({ ...tag })) as GeneratorConfig["tags"] }),
  });
  return normalizeOpenApi(adaptGenerated(output as unknown as OpenApi));
}

/**
 * Converts the generator's output to utoipa's shapes beyond key order.
 * Mutates `doc` and returns it.
 *
 * Empty `webhooks`, component maps, and response descriptions are removed.
 * `$ref` siblings stay beside the reference rather than inside `allOf`.
 * `Ref.nullish()` becomes `oneOf: [{ $ref, description }, { type: "null" }]`.
 *
 * Fields marked with `#[serde(default)]` are not required.
 * Serde `default` metadata on non-struct types and `fieldDefault` also remove fields from `required`.
 *
 * Parameter schemas never include `nullable` or `default`, and omit the parameter description.
 * `Option<T>` parameters can be optional; `Option<Ref>` parameters remain plain `$ref`.
 *
 * Rust types from core serde builders set utoipa's `type`, `format`, and `minimum: 0`.
 * The adapter drops those builders' serde metadata.
 * Exact builders such as `i64Exact()` serialize as integers, matching their number-builder twins.
 * `bigint` defaults and examples serialize as JSON integers.
 */
export function adaptGenerated(doc: OpenApi): OpenApi {
  if (isObject(doc.webhooks) && Object.keys(doc.webhooks).length === 0) {
    delete doc.webhooks;
  }
  const components = doc.components;
  if (isObject(components)) {
    for (const kind of Object.keys(components)) {
      const map = components[kind];
      if (isObject(map) && Object.keys(map).length === 0) {
        delete components[kind];
      }
    }
    if (Object.keys(components).length === 0) {
      delete doc.components;
    }
  }
  for (const item of Object.values(isObject(doc.paths) ? doc.paths : {})) {
    if (!isObject(item)) {
      continue;
    }
    adaptParameters(item.parameters);
    for (const operation of Object.values(item)) {
      if (!isObject(operation)) {
        continue;
      }
      adaptParameters(operation.parameters);
      const responses = operation.responses;
      for (const response of Object.values(isObject(responses) ? responses : {})) {
        if (isObject(response) && response.description === "") {
          delete response.description;
        }
      }
    }
  }
  return adaptSchemas(doc) as OpenApi;
}

/**
 * utoipa's `IntoParams`: `Option<T>` is a schema of `T`, `#[serde(default)]` writes no `default`, and a field's
 * doc comment describes the parameter only.
 */
function adaptParameters(parameters: unknown): void {
  if (!Array.isArray(parameters)) {
    return;
  }
  for (const parameter of parameters as unknown[]) {
    const schema = isObject(parameter) ? parameter.schema : undefined;
    if (!isObject(parameter) || !isObject(schema)) {
      continue;
    }
    unwrapNullableRef(schema);
    const withSiblings = refWithSiblings(schema);
    if (withSiblings !== undefined) {
      delete schema.allOf;
      Object.assign(schema, withSiblings);
    }
    if (Array.isArray(schema.enum) && schema.enum.includes(null)) {
      schema.enum = (schema.enum as unknown[]).filter((item) => item !== null);
    }
    if (Array.isArray(schema.type) && schema.type.includes("null")) {
      const types = (schema.type as unknown[]).filter((type) => type !== "null");
      schema.type = types.length === 1 ? types[0] : types;
    }
    delete schema.default;
    if (typeof schema.description === "string" && schema.description === parameter.description) {
      delete schema.description;
    }
  }
}

/**
 * Registered `.nullish()` schemas become `allOf: [{ $ref }, { type: […, "null"] }]` in generator parameters.
 * The adapter converts nullable `Option<Ref>` parameters to utoipa's plain `$ref`.
 * Other keys from the nullable branch remain beside `$ref`.
 */
function unwrapNullableRef(schema: Record<string, unknown>): void {
  const parts = nullableRef(schema);
  if (parts !== undefined) {
    delete schema.allOf;
    Object.assign(schema, { $ref: parts.$ref }, parts.siblings);
  }
}

/**
 * The parts of the generator's `Option<Ref>`, `allOf: [{ $ref }, { type: […, "null"], …siblings }]`: the `$ref`
 * and the keys next to the `type`.
 */
function nullableRef(schema: Record<string, unknown>): { $ref: string; siblings: Record<string, unknown> } | undefined {
  const allOf = schema.allOf;
  if (!Array.isArray(allOf) || allOf.length !== 2) {
    return undefined;
  }
  const [ref, nullable] = allOf as unknown[];
  if (
    !isObject(ref) ||
    typeof ref.$ref !== "string" ||
    Object.keys(ref).length !== 1 ||
    !isObject(nullable) ||
    "$ref" in nullable ||
    !Array.isArray(nullable.type) ||
    !nullable.type.includes("null")
  ) {
    return undefined;
  }
  const siblings = { ...nullable };
  delete siblings.type;
  return { $ref: ref.$ref, siblings };
}

/**
 * Filters utoipa's `required` list for serde defaults.
 * Fields marked with `#[serde(default)]`, non-struct `serde(T, { default: true })`, or `fieldDefault` are omitted.
 * Container defaults differ: a struct-level default keeps its fields required.
 * Struct schemas expose object `properties`; `z.record` maps do not.
 * Serde treats a map's `default` as a field default.
 */
function dropDefaultedFromRequired(schema: Record<string, unknown>): void {
  const properties = schema.properties;
  if (!Array.isArray(schema.required) || !isObject(properties)) {
    return;
  }
  schema.required = (schema.required as unknown[]).filter((key) => {
    const property = typeof key === "string" ? properties[key] : undefined;
    if (!isObject(property)) {
      return true;
    }
    const serde = isObject(property.serde) ? property.serde : {};
    const struct = property.type === "object" && "properties" in property;
    const fieldDefault = serde.fieldDefault === true || (serde.default === true && !struct);
    return !fieldDefault;
  });
}

/** The generator's `{ allOf: [{ $ref }, { description, … }] }` as utoipa's `{ $ref, description, … }`. */
function refWithSiblings(value: Record<string, unknown>): Record<string, unknown> | undefined {
  const allOf = value.allOf;
  if (!Array.isArray(allOf) || allOf.length !== 2 || Object.keys(value).length !== 1) {
    return undefined;
  }
  const [ref, rest] = allOf as unknown[];
  if (
    !isObject(ref) ||
    typeof ref.$ref !== "string" ||
    Object.keys(ref).length !== 1 ||
    !isObject(rest) ||
    "type" in rest ||
    "$ref" in rest
  ) {
    return undefined;
  }
  const siblings = { ...rest };
  delete siblings.serde;
  delete siblings[SERDE_TYPE];
  return { $ref: ref.$ref, ...siblings };
}

/** utoipa's `type`, `format` and unsigned `minimum` for each Rust type a serde builder names. */
const RUST_TYPES: Record<string, { type?: "integer" | "number"; format?: string; unsigned?: boolean }> = {
  u8: { type: "integer", format: "int32", unsigned: true },
  u16: { type: "integer", format: "int32", unsigned: true },
  u32: { type: "integer", format: "int32", unsigned: true },
  u64: { type: "integer", format: "int64", unsigned: true },
  usize: { type: "integer", unsigned: true },
  i8: { type: "integer", format: "int32" },
  i16: { type: "integer", format: "int32" },
  i32: { type: "integer", format: "int32" },
  i64: { type: "integer", format: "int64" },
  isize: { type: "integer" },
  f32: { type: "number", format: "float" },
  f64: { type: "number", format: "double" },
  uuid: { format: "uuid" },
  datetime: { format: "date-time" },
  datetimeDb: { format: "date-time" },
  date: { format: "date" },
};

/**
 * Rewrites `{ allOf: [{ $ref }, { description, … }] }` as `{ $ref, description, … }` throughout `value`.
 * Converts Rust types from serde builders into utoipa's schema.
 */
function adaptSchemas(value: unknown): unknown {
  if (typeof value === "bigint") {
    // `bigint` values from exact-builder defaults, examples, and minimums serialize as JSON integers, as utoipa emits them.
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : JSON.rawJSON(value.toString());
  }
  if (Array.isArray(value)) {
    return value.map(adaptSchemas);
  }
  if (!isObject(value)) {
    return value;
  }
  const option = nullableRef(value);
  if (option !== undefined && Object.keys(value).length === 1) {
    // `Option<Ref>`: utoipa's `oneOf: [{ $ref, description }, { type: "null" }]`, other keys (`default`) outside.
    const { description, ...outer } = option.siblings;
    delete outer.serde;
    delete outer[SERDE_TYPE];
    const first = description === undefined ? { $ref: option.$ref } : { $ref: option.$ref, description };
    return adaptSchemas({ oneOf: [first, { type: "null" }], ...outer });
  }
  dropDefaultedFromRequired(value);
  const withSiblings = refWithSiblings(value);
  if (withSiblings !== undefined) {
    return adaptSchemas(withSiblings);
  }
  if ("serde" in value || SERDE_TYPE in value) {
    const serde = value.serde;
    const type = typeof value[SERDE_TYPE] === "string" ? value[SERDE_TYPE] : isObject(serde) ? serde.type : undefined;
    delete value.serde;
    delete value[SERDE_TYPE];
    const rust = typeof type === "string" ? RUST_TYPES[type] : undefined;
    if (rust !== undefined && !("$ref" in value)) {
      applyRustType(value, rust);
    }
  }
  for (const key of Object.keys(value)) {
    value[key] = adaptSchemas(value[key]);
  }
  return value;
}

function numeric(type: unknown): boolean {
  return type === "number" || type === "integer";
}

/** What the generator writes for a `bigint` (the exact builders): a string of digits. */
const BIGINT_PATTERN = "^\\d+$";

function applyRustType(schema: Record<string, unknown>, rust: (typeof RUST_TYPES)[string]): void {
  if (rust.type === "integer" && schema.pattern === BIGINT_PATTERN) {
    // `i64Exact()` and its kin are the same Rust type as `i64()`: an integer, not the generator's digit string.
    if (schema.type === "string") {
      schema.type = rust.type;
      delete schema.pattern;
    } else if (Array.isArray(schema.type) && schema.type.includes("string")) {
      schema.type = (schema.type as unknown[]).map((type) => (type === "string" ? rust.type : type));
      delete schema.pattern;
    }
  }
  if (rust.type !== undefined) {
    if (numeric(schema.type)) {
      schema.type = rust.type;
    } else if (Array.isArray(schema.type)) {
      schema.type = (schema.type as unknown[]).map((type) => (numeric(type) ? rust.type : type));
    }
  }
  if (rust.format !== undefined && schema.format === undefined) {
    schema.format = rust.format;
  }
  if (rust.unsigned === true && schema.minimum === undefined && schema.exclusiveMinimum === undefined) {
    schema.minimum = 0;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
