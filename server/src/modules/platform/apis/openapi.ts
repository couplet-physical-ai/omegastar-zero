// OpenAPI document for generated config API routes.
//
// Rust builds a `serde_json::Value` with sorted `BTreeMap` objects.
// It then reads that value into `utoipa::openapi::OpenApi`.
// This round trip uses utoipa's struct field order. It also drops empty `required` lists and unsupported keys.
// Here, `json` builds the sorted value. Core's `normalizeOpenApi` reproduces the round trip.
// `document` returns the result serialized by the Rust server.
//
// `kind_schema` stores number-field bounds as `Value::from(f64)`.
// Standalone serialization for platform settings writes them as `f64` (`1.0`), so `kindSchema` wraps them in core's `F64`.
// Inside `document`, utoipa stores them as `Number` and `omit_decimal_zero` writes `1` or `0.5`; see
// [`utoipaNumber`]. Integer bounds beyond 2^53 are `bigint`s in the spec and are written as raw JSON.
// Core preserves those bounds exactly.

import { compareUtf8, F64, f64, type OpenApi, openapi, VERSION } from "../../../core/index.ts";
import { pascal, rules as describeRules } from "./describe.ts";
import type { ApiSpec, Field, FieldKind } from "./spec.ts";
import { intValue, isNumberLeaf, kindClass, kindSequence } from "./spec.ts";

/** The `OpenAPI` document `document` returns: plain JSON in utoipa's shape (core's `OpenApi`). */
export type OpenApiDoc = OpenApi;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isNumberLeaf(value);
}

/** Sets an own enumerable key, also for keys such as `__proto__`. */
function put(target: JsonObject, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** A `serde_json` object: its keys sorted, as the `BTreeMap` behind `serde_json::Map` keeps them. */
function json(entries: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const key of Object.keys(entries).toSorted(compareUtf8)) {
    put(out, key, entries[key]);
  }
  return out;
}

/** The field names of a spec in the order its `BTreeMap` iterates. */
function fieldNames(spec: ApiSpec): string[] {
  return Object.keys(spec.fields).toSorted(compareUtf8);
}

/** `(name, field)` of every field, in name order. */
function fields(spec: ApiSpec): [string, Field][] {
  return fieldNames(spec).map((name): [string, Field] => [name, spec.fields[name] as Field]);
}

/** `Option<T>`: `null` and missing are both `None`. */
function some<T>(value: T | null | undefined): T | undefined {
  return value === null ? undefined : value;
}

/**
 * The `OpenAPI` 3.1 document for generated `/api/v1/x/<slug>` routes.
 * Rust returns `Err` only if the built value cannot be read as an `OpenApi`.
 * Values built here always satisfy that shape, so the normalizer does not throw.
 */
export function document(apis: Iterable<readonly [string, ApiSpec]>): OpenApiDoc {
  const paths: JsonObject = {};
  const schemas: JsonObject = {};
  for (const [slug, spec] of apis) {
    const name = `X${pascal(slug)}`;
    put(schemas, name, itemSchema(spec));
    put(schemas, `${name}New`, newSchema(spec));
    put(schemas, `${name}Patch`, patchSchema(spec));
    const ops = new Ops(slug, spec, name, rulesText(spec));
    const base = `/api/v1/x/${slug}`;
    put(paths, base, ops.collection());
    put(paths, `${base}/{id}`, ops.record());
    put(paths, `${base}/_query`, ops.query());
    put(paths, `${base}/_batch`, ops.batch());
  }
  const doc = json({
    openapi: "3.1.0",
    info: json({ title: "Omegastar Zero config APIs", version: VERSION }),
    paths: json(paths),
    components: json({ schemas: json(schemas) }),
  });
  return openapi.normalizeOpenApi(doc as OpenApi);
}

/** `base` with the defined entries of `extra` added (a `BTreeMap` insert: keys stay sorted). */
function withEntries(base: unknown, extra: [string, unknown][]): unknown {
  if (!isObject(base)) {
    return base;
  }
  const map: JsonObject = { ...base };
  for (const [key, value] of extra) {
    if (value !== undefined) {
      put(map, key, value);
    }
  }
  return json(map);
}

/** [`withEntries`] on an object. */
function withObject(base: JsonObject, extra: [string, unknown][]): JsonObject {
  return withEntries(base, extra) as JsonObject;
}

/**
 * An f64 bound (`minimum` or `maximum`) in an OpenAPI document.
 *
 * Utoipa stores the bound as `Number::Float`. It serializes it with `omit_decimal_zero`.
 * Whole values within the i64 range become integers (`1`, not `1.0`). At `2^63`, the value saturates at `i64::MAX`.
 * Other values keep serde_json's f64 format: `0.5`, `1e-6`, or `1e+19`.
 *
 * Returns a plain number for whole values within the i64 range.
 * Core writes those values as exact integers, even beyond 2^53.
 * Other inputs return core's `F64`, which `serializeOpenApi` writes in serde_json's f64 format.
 */
export function utoipaNumber(n: number): number | F64 {
  return Number.isInteger(n) && n >= -(2 ** 63) && n <= 2 ** 63 ? n : f64(n);
}

/**
 * The JSON Schema for a field kind, matching Rust's `kind_schema` value.
 * Keys are sorted. Number-field bounds use core's `F64`, so `jsonText` writes `1.0` as serde_json does.
 */
export function kindSchema(kind: FieldKind): JsonObject {
  return schemaOfKind(kind, f64);
}

/** `Value::from(i64)` of an integer field's bound: raw JSON past 2^53, so every writer keeps it exact. */
function integer(n: number | bigint | undefined): unknown {
  return n === undefined ? undefined : intValue(n);
}

/** `kind_schema`, with `number` making the JSON value of a number field's f64 bound. */
function schemaOfKind(kind: FieldKind, number: (n: number) => unknown): JsonObject {
  const bound = (n: number | undefined) => (n === undefined ? undefined : number(n));
  switch (kind.type) {
    case "string":
      return withObject(json({ type: "string" }), [
        ["maxLength", some(kind.max)],
        ["readOnly", some(kind.sequence) === undefined ? undefined : true],
      ]);
    case "text":
      return withObject(json({ type: "string" }), [["maxLength", some(kind.max)]]);
    case "integer":
      return withObject(json({ type: "integer", format: "int64" }), [
        ["minimum", integer(some(kind.min))],
        ["maximum", integer(some(kind.max))],
      ]);
    case "number":
      return withObject(json({ type: "number" }), [
        ["minimum", bound(some(kind.min))],
        ["maximum", bound(some(kind.max))],
      ]);
    case "boolean":
      return json({ type: "boolean" });
    case "date":
      return json({ type: "string", format: "date" });
    case "datetime":
      return json({ type: "string", format: "date-time" });
    case "enum":
      return json({ type: "string", enum: [...kind.values] });
    case "ref":
      return json({ type: "string", format: "uuid", description: `The id of a ${kind.to} record.` });
    case "person":
      return json({ type: "string", format: "uuid", description: "The id of a person." });
    case "json":
      return any();
    case "array":
      return json({ type: "array", items: schemaOfKind(kind.items, number) });
  }
}

/** Any JSON value. */
function any(): JsonObject {
  return json({ type: ["object", "array", "string", "number", "boolean", "null"] });
}

/** Whether a schema also takes `null`. */
type Null = "allowed" | "refused";

/** Optional fields take `null`; required ones never do. */
function nullOf(field: Field): Null {
  return field.required === true ? "refused" : "allowed";
}

function fieldSchema(field: Field, nullable: Null): JsonObject {
  const about = [some(field.title), some(field.description)].filter((text) => text !== undefined);
  const schema = withObject(schemaOfKind(field, utoipaNumber), [
    ["description", about.length > 0 ? about.join(" — ") : undefined],
  ]);
  if (nullable === "allowed" && typeof schema.type === "string") {
    schema.type = [schema.type, "null"];
  }
  return schema;
}

function object(properties: JsonObject, required: string[]): JsonObject {
  return json({ type: "object", properties, required });
}

function itemSchema(spec: ApiSpec): JsonObject {
  const properties: JsonObject = {};
  put(properties, "id", json({ type: "string", format: "uuid" }));
  put(properties, "created_at", json({ type: "string", format: "date-time" }));
  put(properties, "updated_at", json({ type: "string", format: "date-time" }));
  put(properties, "created_by", json({ type: ["string", "null"], format: "uuid" }));
  put(properties, "updated_by", json({ type: ["string", "null"], format: "uuid" }));
  const required = Object.keys(properties).toSorted(compareUtf8);
  for (const [name, field] of fields(spec)) {
    put(properties, name, fieldSchema(field, nullOf(field)));
    required.push(name);
  }
  const description = `${spec.title} — ${spec.description}`;
  return withObject(object(json(properties), required), [["description", description]]);
}

/** The fields a client writes: all but those with a server-assigned sequence. */
function writable(spec: ApiSpec): [string, Field][] {
  return fields(spec).filter(([, f]) => some(kindSequence(f)) === undefined);
}

function newSchema(spec: ApiSpec): JsonObject {
  const properties: JsonObject = {};
  put(
    properties,
    "id",
    json({
      type: "string",
      format: "uuid",
      description: "A version 7 UUID; the server picks one when absent.",
    }),
  );
  const required: string[] = [];
  for (const [name, field] of writable(spec)) {
    put(properties, name, fieldSchema(field, "refused"));
    if (field.required === true && some(field.default) === undefined) {
      required.push(name);
    }
  }
  return object(json(properties), required);
}

function patchSchema(spec: ApiSpec): JsonObject {
  const properties: JsonObject = {};
  for (const [name, field] of writable(spec)) {
    put(properties, name, fieldSchema(field, nullOf(field)));
  }
  return object(json(properties), []);
}

function rulesText(spec: ApiSpec): string {
  const text = describeRules(spec);
  return text === "" ? text : `Rules: ${text}.`;
}

function refer(name: string): JsonObject {
  return json({ $ref: `#/components/schemas/${name}` });
}

function body(schema: unknown): JsonObject {
  return json({ required: true, content: json({ "application/json": json({ schema }) }) });
}

function answer(description: string, schema: unknown): JsonObject {
  return json({ description, content: json({ "application/json": json({ schema }) }) });
}

const ERROR = 'Error: {"error": {"code", "message", "hint"}}';

/** The operations of one API. */
class Ops {
  constructor(
    readonly slug: string,
    readonly spec: ApiSpec,
    readonly name: string,
    readonly rules: string,
  ) {}

  operation(verb: string, summary: string, description: string, [status, response]: [string, unknown]): JsonObject {
    const slug = this.slug;
    const responses: JsonObject = {};
    put(responses, status, response);
    put(responses, "default", json({ description: ERROR }));
    return json({
      operationId: `x.${slug}.${verb}`,
      tags: [`x.${slug}`],
      summary,
      description,
      responses: json(responses),
    });
  }

  page(): JsonObject {
    return json({
      type: "object",
      properties: json({
        items: json({ type: "array", items: refer(this.name) }),
        next_cursor: json({ type: ["string", "null"] }),
      }),
      required: ["items", "next_cursor"],
    });
  }

  collection(): JsonObject {
    const title = this.spec.title;
    const list = this.operation("list", `List ${title} records`, listHelp(this.spec), [
      "200",
      answer("A page of records", this.page()),
    ]);
    const create = this.operation("create", `Create a ${title} record`, this.rules, [
      "201",
      answer("The new record", refer(this.name)),
    ]);
    return json({
      get: withObject(list, [["parameters", listParameters(this.spec)]]),
      post: withObject(create, [["requestBody", body(refer(`${this.name}New`))]]),
    });
  }

  record(): JsonObject {
    const title = this.spec.title;
    const appendOnly = this.spec.rules.append_only === true;
    const noDelete = this.spec.rules.no_delete === true;
    const record = refer(this.name);
    const get = this.operation("get", `Get one ${title} record`, "", ["200", answer("The record", record)]);
    let update: JsonObject | undefined;
    if (!appendOnly) {
      const help = `Sets the given fields; null clears an optional one. ${this.rules}`;
      const operation = this.operation("update", `Update a ${title} record`, help, [
        "200",
        answer("The record", record),
      ]);
      update = withObject(operation, [["requestBody", body(refer(`${this.name}Patch`))]]);
    }
    const remove =
      !appendOnly && !noDelete
        ? this.operation("delete", `Delete a ${title} record`, this.rules, ["204", json({ description: "Deleted" })])
        : undefined;
    const id = [
      json({ name: "id", in: "path", required: true, schema: json({ type: "string", format: "uuid" }) }),
    ];
    return withObject(json({ parameters: id, get }), [
      ["patch", update],
      ["delete", remove],
    ]);
  }

  query(): JsonObject {
    const query = this.operation(
      "query",
      `Query ${this.spec.title} records`,
      "Conditions are ANDed; the page continues with next_cursor.",
      ["200", answer("A page of records", this.page())],
    );
    return json({ post: withObject(query, [["requestBody", body(querySchema())]]) });
  }

  batch(): JsonObject {
    const help = `Runs 1-100 ops in one transaction: all succeed or none does. ${this.rules}`;
    const batch = this.operation("batch", `Write many ${this.spec.title} records at once`, help, [
      "200",
      answer("One result per op", batchResultSchema(this.name)),
    ]);
    return json({ post: withObject(batch, [["requestBody", body(batchSchema(this.name))]]) });
  }
}

/** The fields a list filters by: every one that is not json or array. */
function filterable(spec: ApiSpec): [string, Field][] {
  return fields(spec).filter(([, f]) => kindClass(f) !== "json");
}

function listHelp(spec: ApiSpec): string {
  const filters = filterable(spec).map(([name]) => name);
  return (
    `Newest first. Filter by equality with ?<field>=<value> on ${filters.join(", ")}; ` +
    "sort with ?sort=<field> or ?sort=-<field>; search text with ?q=."
  );
}

function listParameters(spec: ApiSpec): JsonObject[] {
  const fixed = [
    json({
      name: "limit",
      in: "query",
      required: false,
      schema: json({ type: "integer", minimum: 1, maximum: 200 }),
    }),
    json({ name: "cursor", in: "query", required: false, schema: json({ type: "string" }) }),
    json({
      name: "sort",
      in: "query",
      required: false,
      schema: json({ type: "string" }),
      description: "A field, or -field for descending.",
    }),
    json({
      name: "q",
      in: "query",
      required: false,
      schema: json({ type: "string" }),
      description: "Case-insensitive text search.",
    }),
  ];
  const filters = filterable(spec).map(([name, field]) =>
    json({ name, in: "query", required: false, schema: schemaOfKind(field, utoipaNumber) }),
  );
  return [...fixed, ...filters];
}

function querySchema(): JsonObject {
  const ops = ["eq", "ne", "lt", "lte", "gt", "gte", "in", "contains", "starts_with", "is_null", "not_null"];
  return json({
    type: "object",
    properties: json({
      where: json({
        type: "array",
        items: json({
          type: "object",
          properties: json({
            field: json({ type: "string" }),
            op: json({ type: "string", enum: ops }),
            value: withObject(any(), [["description", "The operand; an array for in."]]),
          }),
          required: ["field", "op"],
        }),
      }),
      q: json({ type: "string" }),
      sort: json({ type: "string" }),
      limit: json({ type: "integer", minimum: 1, maximum: 200 }),
      cursor: json({ type: "string" }),
    }),
  });
}

function batchSchema(name: string): JsonObject {
  const expect = json({ type: "object", description: "Field values the stored record must have." });
  const create = json({
    type: "object",
    required: ["op", "data"],
    properties: json({
      op: json({ type: "string", enum: ["create"] }),
      data: refer(`${name}New`),
      ref: json({ type: "string" }),
    }),
  });
  const update = json({
    type: "object",
    required: ["op", "id", "patch"],
    properties: json({
      op: json({ type: "string", enum: ["update"] }),
      id: json({ type: "string" }),
      patch: refer(`${name}Patch`),
      expect,
    }),
  });
  const remove = json({
    type: "object",
    required: ["op", "id"],
    properties: json({ op: json({ type: "string", enum: ["delete"] }), id: json({ type: "string" }), expect }),
  });
  return json({
    type: "object",
    properties: json({
      note: json({ type: "string" }),
      ops: json({ type: "array", minItems: 1, maxItems: 100, items: json({ oneOf: [create, update, remove] }) }),
    }),
    required: ["ops"],
  });
}

function batchResultSchema(name: string): JsonObject {
  return json({
    type: "object",
    properties: json({
      results: json({
        type: "array",
        items: json({
          type: "object",
          properties: json({
            op: json({ type: "string" }),
            item: json({ oneOf: [refer(name), json({ type: "null" })] }),
          }),
          required: ["op", "item"],
        }),
      }),
    }),
    required: ["results"],
  });
}
