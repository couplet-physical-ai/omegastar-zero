/**
 * Collects the docs OpenAPI operations and schemas. Request helpers reuse route schemas and add their descriptions.
 * Serde defaults remain optional and do not appear as `default` values.
 */
import { z } from "zod";

import { type F64, OpenApiRegistry, serde, type SerdeMeta, type ZodOpenAPIMetadata } from "../../../core/index.ts";

/** The operations and schemas of the docs fragment. */
export const registry = new OpenApiRegistry();

/**
 * Describes the JSON a route writes for a TypeScript type `T`. Optional fields can be omitted or `null`. String
 * unions map to strings, `F64` maps to numbers, and maps and JSON objects map to records. Methods are omitted. Each
 * answer schema is checked against the route's output type, so required fields and JSON types stay aligned.
 */
export type Answer<T> = 0 extends 1 & T
  ? unknown
  : T extends string
    ? string
    : T extends number | F64
      ? number
      : T extends boolean
        ? boolean
        : T extends null | undefined
          ? T
          : T extends readonly (infer E)[]
            ? Answer<E>[]
            : T extends ReadonlyMap<string, infer V>
              ? Record<string, Answer<V>>
              : T extends (...args: never[]) => unknown
                ? never
                : T extends object
                  ? string extends keyof T
                    ? Record<string, unknown>
                    : AnswerObject<T>
                  : T;

/** The keys of `T` that hold data (not methods). */
type DataKeys<T> = { [K in keyof T]-?: T[K] extends (...args: never[]) => unknown ? never : K }[keyof T];

/** The data keys of `T` that may be `null` or left out. */
type OptionKeys<T> = {
  [K in DataKeys<T>]-?: null extends T[K] ? K : undefined extends T[K] ? K : never;
}[DataKeys<T>];

/** utoipa wrote every `Option` field as nullable and not required, also where serde skips `None`. */
type AnswerObject<T> = { [K in Exclude<DataKeys<T>, OptionKeys<T>>]: Answer<T[K]> } & {
  [K in OptionKeys<T>]?: Answer<T[K]> | null;
};

/** Request types registered as components, by the schema instance the routes use: their uses become `$ref`s. */
const components = new Map<z.ZodType, z.ZodType>();

/**
 * Registers `schema` as component `name`. Uses `doc` as its description when provided. Fields in [`documented`]
 * schemas that reuse this instance refer to the registered component.
 */
export function component<S extends z.ZodType>(
  name: string,
  schema: S,
  doc?: string | z.ZodType,
): z.ZodType<z.output<S>> {
  const shown = doc === undefined ? schema : typeof doc === "string" ? schema.describe(doc) : doc;
  const registered = registry.register(name, shown);
  components.set(schema, registered);
  return registered as z.ZodType<z.output<S>>;
}

/**
 * Description and field schemas for a request. A field value can be a description string or a schema override.
 */
export interface Doc {
  description?: string;
  fields?: Record<string, string | z.ZodType>;
}

/**
 * Builds an OpenAPI object schema from the fields a route reads. Preserves field order and represents serde defaults
 * as optional. Uses registered components as `$ref`s. `doc` can describe fields or override their schema.
 * Fields named by `doc` must exist in the route schema. Schema overrides preserve the route field's optionality.
 */
export function documented(schema: z.ZodType, doc: Doc = {}): z.ZodObject {
  return document(schema, doc, true);
}

/** [`documented`] for a query string: utoipa wrote its parameters' types inline, never as a `$ref`. */
export function documentedQuery(schema: z.ZodType, doc: Doc = {}): z.ZodObject {
  return document(schema, doc, false);
}

function document(schema: z.ZodType, doc: Doc, refs: boolean): z.ZodObject {
  const struct = objectOf(schema);
  const shape: Record<string, z.ZodType> = {};
  for (const [key, field] of Object.entries(struct.shape)) {
    shape[key] = documentedField(field as z.ZodType, refs);
  }
  for (const [key, text] of Object.entries(doc.fields ?? {})) {
    const field = shape[key];
    if (field === undefined) {
      throw new Error(`the request schema has no field \`${key}\``);
    }
    if (typeof text === "string") {
      shape[key] = described(field, text);
    } else {
      shape[key] = field instanceof z.ZodOptional && !(text instanceof z.ZodOptional) ? text.optional() : text;
    }
  }
  const out = struct.def.catchall instanceof z.ZodNever ? z.strictObject(shape) : z.object(shape);
  return doc.description === undefined ? out : out.describe(doc.description);
}

/** The query object of an operation that reads several query structs (Rust `params(A, B)`), fields in order. */
export function query(...parts: z.ZodObject[]): z.ZodObject {
  return z.object(Object.assign({}, ...parts.map((part) => part.shape)) as z.ZodRawShape);
}

/** The type of field `key` of a request schema, without its `Option`/default wrappers. */
export function fieldType<S extends z.ZodType, K extends keyof z.output<S> & string>(
  schema: S,
  key: K,
): z.ZodType<NonNullable<z.output<S>[K]>> {
  let field = objectOf(schema).shape[key] as z.ZodType | undefined;
  if (field === undefined) {
    throw new Error(`the request schema has no field \`${key}\``);
  }
  while (field instanceof z.ZodOptional || field instanceof z.ZodNullable || field instanceof z.ZodDefault) {
    field = field.unwrap() as z.ZodType;
  }
  return field as z.ZodType<NonNullable<z.output<S>[K]>>;
}

/** A query parameter written before the path ones, as plain OpenAPI. */
export interface QueryParam {
  description: string;
  schema: Record<string, unknown>;
}

/**
 * Uses plain OpenAPI parameters when query fields precede path fields in the route definition. OpenAPI lists path
 * parameters first, so this helper places query parameters before them.
 * `params` lists the query schema fields in order.
 */
export function queryFirst(
  schema: z.ZodType,
  params: Record<string, QueryParam>,
): { name: string; in: "query"; description: string; required: false; schema: Record<string, unknown> }[] {
  const names = Object.keys(params);
  const fields = Object.keys(objectOf(schema).shape);
  if (names.join() !== fields.join()) {
    throw new Error(`query parameters ${names.join()} are not the schema's fields ${fields.join()}`);
  }
  return names.map((name) => {
    const param = params[name] as QueryParam;
    return { name, in: "query", description: param.description, required: false, schema: param.schema };
  });
}

/** `{"type":"object"}`: a `serde_json::Value` utoipa documented as an object. */
export function object(): z.ZodType<Record<string, unknown>> {
  return z.custom<Record<string, unknown>>((v) => typeof v === "object" && v !== null).openapi({ type: "object" });
}

/** `{"type":["object","null"]}`: an `Option<serde_json::Value>` utoipa documented as an object. */
export function objectOrNull(): z.ZodType<Record<string, unknown> | null> {
  return z
    .custom<Record<string, unknown> | null>((v) => typeof v === "object")
    .openapi({ type: ["object", "null"] } as ZodOpenAPIMetadata);
}

function objectOf(schema: z.ZodType): z.ZodObject {
  const inner = schema instanceof z.ZodPipe ? (schema.in as z.ZodType) : schema;
  if (!(inner instanceof z.ZodObject)) {
    throw new Error("a request schema is a z.object");
  }
  return inner;
}

function documentedField(field: z.ZodType, refs: boolean): z.ZodType {
  const registered = refs ? components.get(field) : undefined;
  if (registered !== undefined) {
    return registered;
  }
  if (field instanceof z.ZodDefault) {
    return documentedField(field.unwrap() as z.ZodType, refs).optional();
  }
  if (!refs && field instanceof z.ZodNullable) {
    // A query parameter of type `Option<T>` is a `T` that may be left out.
    return documentedField(field.unwrap() as z.ZodType, refs);
  }
  if (field instanceof z.ZodOptional || field instanceof z.ZodNullable) {
    const inner = field.unwrap() as z.ZodType;
    const doc = documentedField(inner, refs);
    if (doc === inner) {
      return field;
    }
    return field instanceof z.ZodOptional ? doc.optional() : doc.nullable();
  }
  if (field instanceof z.ZodArray) {
    const element = field.element as z.ZodType;
    const doc = documentedField(element, refs);
    return doc === element ? field : z.array(doc);
  }
  if (field instanceof z.ZodBigInt) {
    // core's exact integers (`i64Exact()`…) read a bigint; utoipa showed the Rust integer type.
    return serde(z.number(), { type: (field.meta() as { serde?: SerdeMeta } | undefined)?.serde?.type });
  }
  return field;
}

/**
 * Adds a description to a schema field. Optional fields remain optional. Nullable component fields retain a `null`
 * branch.
 */
function described(field: z.ZodType, text: string): z.ZodType {
  if (field instanceof z.ZodOptional) {
    return described(field.unwrap() as z.ZodType, text).optional();
  }
  if (field instanceof z.ZodNullable && isComponent(field.unwrap() as z.ZodType)) {
    return z.union([(field.unwrap() as z.ZodType).describe(text), z.null()]);
  }
  return field.describe(text);
}

function isComponent(schema: z.ZodType): boolean {
  for (const registered of components.values()) {
    if (registered === schema) {
      return true;
    }
  }
  return false;
}
