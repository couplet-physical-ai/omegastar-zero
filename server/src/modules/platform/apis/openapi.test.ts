// A byte-for-byte check against the document serialized by the Rust build.
// It also checks the parity kit's golden config API document.

import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { F64, jsonText, openapi, parseJson, VERSION } from "../../../core/index.ts";
import { document, kindSchema, utoipaNumber } from "./openapi.ts";
import { type ApiSpec, type FieldKind, parseApiSpec } from "./spec.ts";

type Json = Record<string, unknown>;

function spec(rules: unknown): ApiSpec {
  return parseApiSpec({
    title: "Parts",
    fields: {
      code: { type: "string", max: 20, sequence: { format: "P-{n}" } },
      name: { type: "string", required: true, title: "Name" },
      qty: { type: "integer", min: 0, max: 9, required: true, default: 0 },
      weight: { type: "number", min: 0.5, max: 2.5 },
      kind: { type: "enum", values: ["a", "b"] },
      parent: { type: "ref", to: "parts" },
      owner: { type: "person" },
      when: { type: "datetime" },
      day: { type: "date" },
      ok: { type: "boolean" },
      notes: { type: "text", max: 9 },
      data: { type: "json" },
      tags: { type: "array", items: { type: "string" } },
    },
    rules,
  });
}

/** `serde_json::to_value(document(..))`: the document as the server writes it, read back. */
function doc(rules: unknown): Json {
  return JSON.parse(openapi.serializeOpenApi(document([["parts", spec(rules)]]))) as Json;
}

/** `value[key]` of a JSON object, `undefined` for anything else (as `serde_json::Value`'s `Index` gives `Null`). */
function at(value: unknown, ...keys: (string | number)[]): unknown {
  let here = value;
  for (const key of keys) {
    if (typeof here !== "object" || here === null) {
      return undefined;
    }
    here = (here as Record<string | number, unknown>)[key];
  }
  return here;
}

function schemaAt(value: Json, path: string, method: string, place: string): unknown {
  const op = at(value, "paths", path, method);
  const where = place === "body" ? at(op, "requestBody") : at(op, "responses", place);
  return at(where, "content", "application/json", "schema");
}

function docOfAppendOnly(): Json {
  return at(doc({ append_only: true }), "paths", "/api/v1/x/parts/{id}") as Json;
}

describe("openapi", () => {
  test("bodies_and_answers_name_their_schemas", () => {
    const value = doc({});
    const [all, one] = ["/api/v1/x/parts", "/api/v1/x/parts/{id}"];
    const item = { $ref: "#/components/schemas/XParts" };
    expect(schemaAt(value, all, "post", "body")).toStrictEqual({ $ref: "#/components/schemas/XPartsNew" });
    expect(at(value, "paths", all, "post", "requestBody", "required")).toBe(true);
    expect(schemaAt(value, one, "patch", "body")).toStrictEqual({ $ref: "#/components/schemas/XPartsPatch" });
    expect(schemaAt(value, one, "get", "200")).toStrictEqual(item);
    const page = schemaAt(value, all, "get", "200");
    expect([at(page, "properties", "items", "items"), at(page, "required")]).toStrictEqual([
      item,
      ["items", "next_cursor"],
    ]);
    expect(schemaAt(value, "/api/v1/x/parts/_query", "post", "200")).toStrictEqual(page);
    const query = schemaAt(value, "/api/v1/x/parts/_query", "post", "body");
    expect(at(query, "properties", "where", "items", "required")).toStrictEqual(["field", "op"]);
    expect(at(query, "properties", "limit", "maximum")).toBe(200);
    const batch = schemaAt(value, "/api/v1/x/parts/_batch", "post", "body");
    const kinds = at(batch, "properties", "ops", "items", "oneOf") as unknown[];
    expect(Array.isArray(kinds)).toBe(true);
    const ops = kinds.map((k) => at(k, "properties", "op", "enum", 0));
    expect(ops).toStrictEqual(["create", "update", "delete"]);
    expect(at(kinds[0], "properties", "data")).toStrictEqual({ $ref: "#/components/schemas/XPartsNew" });
    expect(at(batch, "required")).toStrictEqual(["ops"]);
    const results = schemaAt(value, "/api/v1/x/parts/_batch", "post", "200");
    const result = at(results, "properties", "results", "items");
    expect(at(result, "properties", "item", "oneOf")).toStrictEqual([item, { type: "null" }]);
    expect(at(results, "required")).toStrictEqual(["results"]);
  });

  test("every_route_has_an_operation_id", () => {
    const value = doc({});
    const ids = (
      [
        ["/api/v1/x/parts", "get"],
        ["/api/v1/x/parts", "post"],
        ["/api/v1/x/parts/{id}", "get"],
        ["/api/v1/x/parts/{id}", "patch"],
        ["/api/v1/x/parts/{id}", "delete"],
        ["/api/v1/x/parts/_query", "post"],
        ["/api/v1/x/parts/_batch", "post"],
      ] as const
    ).map(([path, method]) => at(value, "paths", path, method, "operationId"));
    expect(ids).toStrictEqual([
      "x.parts.list",
      "x.parts.create",
      "x.parts.get",
      "x.parts.update",
      "x.parts.delete",
      "x.parts.query",
      "x.parts.batch",
    ]);
    expect(at(value, "paths", "/api/v1/x/parts", "get", "tags")).toStrictEqual(["x.parts"]);
  });

  test("rules_remove_the_routes_they_forbid", () => {
    const value = doc({ no_delete: true });
    const one = at(value, "paths", "/api/v1/x/parts/{id}") as Json;
    expect(Object.hasOwn(one, "delete")).toBe(false);
    expect(String(at(one, "patch", "description"))).toContain("records are never deleted");
    const frozen = docOfAppendOnly();
    expect(Object.hasOwn(frozen, "patch") || Object.hasOwn(frozen, "delete")).toBe(false);
    expect(Object.hasOwn(frozen, "get")).toBe(true);
  });

  test("item_schemas_carry_types_limits_and_nullability", () => {
    const value = doc({});
    const item = at(value, "components", "schemas", "XParts");
    const p = at(item, "properties");
    const cases: [string, unknown][] = [
      ["code", { type: ["string", "null"], maxLength: 20, readOnly: true }],
      ["name", { type: "string", description: "Name" }],
      ["qty", { type: "integer", format: "int64", minimum: 0, maximum: 9 }],
      ["weight", { type: ["number", "null"], minimum: 0.5, maximum: 2.5 }],
      ["kind", { type: ["string", "null"], enum: ["a", "b"] }],
      ["owner", { type: ["string", "null"], format: "uuid", description: "The id of a person." }],
      ["when", { type: ["string", "null"], format: "date-time" }],
      ["day", { type: ["string", "null"], format: "date" }],
      ["ok", { type: ["boolean", "null"] }],
      ["notes", { type: ["string", "null"], maxLength: 9 }],
      ["data", { type: ["object", "array", "string", "number", "boolean", "null"] }],
      ["tags", { type: ["array", "null"], items: { type: "string" } }],
    ];
    for (const [field, schema] of cases) {
      expect(at(p, field), field).toStrictEqual(schema);
    }
    expect(at(p, "parent", "format")).toBe("uuid");
    expect(at(item, "required")).toContain("id");
  });

  test("bodies_leave_out_sequences_and_require_what_has_no_default", () => {
    const value = doc({});
    const created = at(value, "components", "schemas", "XPartsNew") as Json;
    expect(created.required).toStrictEqual(["name"]);
    expect(Object.hasOwn(created.properties as Json, "code")).toBe(false);
    expect(at(created, "properties", "kind", "type")).toBe("string");
    const patch = at(value, "components", "schemas", "XPartsPatch") as Json;
    const required = patch.required;
    expect(!Array.isArray(required) || required.length === 0).toBe(true);
    expect(Object.hasOwn(patch.properties as Json, "code")).toBe(false);
    expect(at(patch, "properties", "kind", "type")).toStrictEqual(["string", "null"]);
    expect(at(patch, "properties", "qty", "type")).toBe("integer");
  });

  test("lists_take_a_filter_per_scalar_field", () => {
    const value = doc({});
    const parameters = at(value, "paths", "/api/v1/x/parts", "get", "parameters") as unknown[];
    const names = parameters.map((p) => at(p, "name") as string);
    expect(names.slice(0, 4)).toStrictEqual(["limit", "cursor", "sort", "q"]);
    expect(names.includes("qty") && names.includes("when")).toBe(true);
    expect(!names.includes("data") && !names.includes("tags")).toBe(true);
    const help = String(at(value, "paths", "/api/v1/x/parts", "get", "description"));
    expect(help.includes("qty") && !help.includes("tags"), help).toBe(true);
  });

  // Not in the Rust tests: the whole document of three APIs, serialized as the server writes it, against what
  // the Rust build (`document` + `serde_json::to_string`) wrote for the same specs.
  test("the_document_matches_the_rust_build_byte_for_byte", () => {
    const apis = RUST_INPUT.map(([slug, value]): [string, ApiSpec] => [slug, parseApiSpec(value)]);
    const written = openapi.serializeOpenApi(document(apis));
    const expected = { ...RUST_DOCUMENT, info: { ...RUST_DOCUMENT.info, version: VERSION } };
    expect(JSON.parse(written)).toStrictEqual(expected);
    expect(written).toBe(JSON.stringify(expected));
  });

  // `kind_schema` is also written alone as a `serde_json::Value` for platform settings.
  // Keys are sorted, and bounds use `f64`; the expected strings match the Rust build's output.
  test("kind_schemas_keep_serde_json_key_order", () => {
    const cases: [unknown, string][] = [
      [{ type: "string", max: 5, sequence: { format: "{n}" } }, '{"maxLength":5,"readOnly":true,"type":"string"}'],
      [{ type: "number", min: 1.5 }, '{"minimum":1.5,"type":"number"}'],
      [{ type: "number", min: 1, max: 2.5 }, '{"maximum":2.5,"minimum":1.0,"type":"number"}'],
      [{ type: "array", items: { type: "number", min: 3 } }, '{"items":{"minimum":3.0,"type":"number"},"type":"array"}'],
      [
        { type: "array", items: { type: "ref", to: "x" } },
        '{"items":{"description":"The id of a x record.","format":"uuid","type":"string"},"type":"array"}',
      ],
      [{ type: "json" }, '{"type":["object","array","string","number","boolean","null"]}'],
      [{ type: "integer", min: -3, max: 4 }, '{"format":"int64","maximum":4,"minimum":-3,"type":"integer"}'],
      [{ type: "enum", values: ["b", "a"] }, '{"enum":["b","a"],"type":"string"}'],
    ];
    for (const [kind, written] of cases) {
      const field = parseApiSpec({ title: "T", fields: { a: kind } }).fields.a as FieldKind;
      expect(jsonText(kindSchema(field))).toBe(written);
    }
  });

  // `omit_decimal_zero` writes whole `f64` values within `i64` as integers, saturating at `i64::MAX`.
  // Other `f64` values use serde_json's format. `i64` bounds stay exact.
  test("bounds_are_written_as_utoipa_writes_numbers", () => {
    expect(utoipaNumber(1)).toBe(1);
    expect(utoipaNumber(0.5)).toBeInstanceOf(F64);
    const kinds = parseJson(
      '{"title":"T","fields":{"a":{"type":"number","min":0.000001,"max":1e19},"b":{"type":"number","min":-0.0,"max":9223372036854775807.0},' +
        '"c":{"type":"integer","min":-9223372036854775808,"max":9007199254740993},"d":{"type":"number","min":-1e300,"max":4503599627370497.0}}}',
    );
    const built = document([["k", parseApiSpec(kinds)]]);
    const written = openapi.serializeOpenApi(built);
    const schema = (name: string): string => {
      const start = written.indexOf(`"${name}":{"type":`, written.indexOf('"XKNew"'));
      return written.slice(start, written.indexOf("}", start) + 1);
    };
    expect(schema("a")).toBe('"a":{"type":"number","maximum":1e+19,"minimum":1e-6}');
    expect(schema("b")).toBe('"b":{"type":"number","maximum":9223372036854775807,"minimum":0}');
    expect(schema("c")).toBe(
      '"c":{"type":"integer","format":"int64","maximum":9007199254740993,"minimum":-9223372036854775808}',
    );
    expect(schema("d")).toBe('"d":{"type":"number","maximum":4503599627370497,"minimum":-1e+300}');
    expect(jsonText(kindSchema(parseApiSpec(kinds).fields.c as FieldKind))).toBe(
      '{"format":"int64","maximum":9007199254740993,"minimum":-9223372036854775808,"type":"integer"}',
    );
    expect(JSON.stringify(kindSchema(parseApiSpec(kinds).fields.a as FieldKind))).toBe(
      '{"maximum":1e+19,"minimum":1e-6,"type":"number"}',
    );
    expect(jsonText(kindSchema(parseApiSpec(kinds).fields.b as FieldKind))).toBe(
      '{"maximum":9.223372036854776e+18,"minimum":-0.0,"type":"number"}',
    );
  });

  // The parity kit's golden files: the sample config API's spec and its `GET …/openapi.json` from v0.2.5.
  // A missing golden file fails the test.
  test("the_sample_config_api_matches_the_golden_document", async () => {
    const golden = resolve(import.meta.dir, "../../../../../tests/parity/golden");
    const sample = (await Bun.file(`${golden}/config-api-sample.json`).json()) as { slug: string; spec: unknown };
    const expected = (await Bun.file(`${golden}/openapi-config-api.json`).json()) as Json;
    const built = JSON.parse(
      openapi.serializeOpenApi(document([[sample.slug, parseApiSpec(sample.spec)]])),
    ) as Json;
    built.info = { ...(built.info as Json), version: "<version>" };
    expect(built).toEqual(expected);
  });

  // The v0.2.5 live `/api/openapi.json` includes the sample config API's paths and schemas.
  // Each path built by `document` appears unchanged.
  // The live document contains no other config API paths.
  test("the_sample_config_api_matches_the_live_merged_document", async () => {
    const golden = resolve(import.meta.dir, "../../../../../tests/parity/golden");
    const sample = (await Bun.file(`${golden}/config-api-sample.json`).json()) as { slug: string; spec: unknown };
    const live = (await Bun.file(`${golden}/openapi.json`).json()) as Json;
    const built = JSON.parse(
      openapi.serializeOpenApi(document([[sample.slug, parseApiSpec(sample.spec)]])),
    ) as Json;
    const paths = built.paths as Json;
    for (const [path, item] of Object.entries(paths)) {
      expect(at(live, "paths", path), path).toStrictEqual(item);
    }
    for (const [name, schema] of Object.entries(at(built, "components", "schemas") as Json)) {
      expect(at(live, "components", "schemas", name), name).toStrictEqual(schema);
    }
    const generated = Object.keys(at(live, "paths") as Json).filter((path) => path.startsWith("/api/v1/x/"));
    expect(generated.toSorted()).toStrictEqual(Object.keys(paths).toSorted());
  });
});

// The specs the Rust build was given and the document it wrote (serde_json, version 0.2.5) for them.
const RUST_INPUT: [string, unknown][] = [["parts", {"title": "Parts", "fields": {"code": {"type": "string", "max": 20, "sequence": {"format": "P-{n}"}}, "name": {"type": "string", "required": true, "title": "Name"}, "qty": {"type": "integer", "min": 0, "max": 9, "required": true, "default": 0}, "weight": {"type": "number", "min": 0.5, "max": 2.5}, "kind": {"type": "enum", "values": ["a", "b"]}, "parent": {"type": "ref", "to": "parts"}, "owner": {"type": "person"}, "when": {"type": "datetime"}, "day": {"type": "date"}, "ok": {"type": "boolean"}, "notes": {"type": "text", "max": 9}, "data": {"type": "json"}, "tags": {"type": "array", "items": {"type": "string"}}}, "rules": {}}], ["buy-list", {"title": "Buy list", "description": "Things to buy.\nNow \"soon\".", "fields": {"item": {"type": "string", "required": true, "title": "Item", "description": "What to buy", "max": 80}, "status": {"type": "enum", "values": ["draft", "sent", "done"], "default": "draft", "required": true}, "owner": {"type": "person", "title": "Owner", "default": "$actor"}, "part": {"type": "ref", "to": "parts", "description": "The part"}, "serial": {"type": "string", "sequence": {"format": "B-{n}", "pad": 3}}, "tags": {"type": "array", "items": {"type": "enum", "values": ["x", "y"]}, "title": "Tags"}, "meta": {"type": "json", "description": "Anything"}, "big": {"type": "number", "min": 1, "max": 1000000000000000.0}, "count": {"type": "integer", "min": -5, "required": true}, "due": {"type": "date", "required": true, "default": "$today"}}, "search": ["item"], "title_field": "item", "rules": {"unique": [{"name": "by_item", "fields": ["item", "part"]}], "immutable": ["part"], "transitions": {"status": {"initial": ["draft"], "allowed": {"draft": ["sent"], "sent": ["done"]}}}, "no_delete": true}}], ["log", {"title": "Log", "fields": {"line": {"type": "text"}}, "rules": {"append_only": true}}]];

const RUST_DOCUMENT = {"openapi":"3.1.0","info":{"title":"Omegastar Zero config APIs","version":"0.2.5"},"paths":{"/api/v1/x/buy-list":{"get":{"tags":["x.buy-list"],"summary":"List Buy list records","description":"Newest first. Filter by equality with ?<field>=<value> on big, count, due, item, owner, part, serial, status; sort with ?sort=<field> or ?sort=-<field>; search text with ?q=.","operationId":"x.buy-list.list","parameters":[{"name":"limit","in":"query","required":false,"schema":{"type":"integer","maximum":200,"minimum":1}},{"name":"cursor","in":"query","required":false,"schema":{"type":"string"}},{"name":"sort","in":"query","description":"A field, or -field for descending.","required":false,"schema":{"type":"string"}},{"name":"q","in":"query","description":"Case-insensitive text search.","required":false,"schema":{"type":"string"}},{"name":"big","in":"query","required":false,"schema":{"type":"number","maximum":1000000000000000,"minimum":1}},{"name":"count","in":"query","required":false,"schema":{"type":"integer","format":"int64","minimum":-5}},{"name":"due","in":"query","required":false,"schema":{"type":"string","format":"date"}},{"name":"item","in":"query","required":false,"schema":{"type":"string","maxLength":80}},{"name":"owner","in":"query","required":false,"schema":{"type":"string","format":"uuid","description":"The id of a person."}},{"name":"part","in":"query","required":false,"schema":{"type":"string","format":"uuid","description":"The id of a parts record."}},{"name":"serial","in":"query","required":false,"schema":{"type":"string","readOnly":true}},{"name":"status","in":"query","required":false,"schema":{"type":"string","enum":["draft","sent","done"]}}],"responses":{"200":{"description":"A page of records","content":{"application/json":{"schema":{"type":"object","required":["items","next_cursor"],"properties":{"items":{"type":"array","items":{"$ref":"#/components/schemas/XBuyList"}},"next_cursor":{"type":["string","null"]}}}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}},"post":{"tags":["x.buy-list"],"summary":"Create a Buy list record","description":"Rules: unique by_item (item, part); never changes once set: part; status starts as draft; status moves only draft → sent, sent → done; records are never deleted; serial is assigned by the server as B-{n}.","operationId":"x.buy-list.create","requestBody":{"content":{"application/json":{"schema":{"$ref":"#/components/schemas/XBuyListNew"}}},"required":true},"responses":{"201":{"description":"The new record","content":{"application/json":{"schema":{"$ref":"#/components/schemas/XBuyList"}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}}},"/api/v1/x/buy-list/_batch":{"post":{"tags":["x.buy-list"],"summary":"Write many Buy list records at once","description":"Runs 1-100 ops in one transaction: all succeed or none does. Rules: unique by_item (item, part); never changes once set: part; status starts as draft; status moves only draft → sent, sent → done; records are never deleted; serial is assigned by the server as B-{n}.","operationId":"x.buy-list.batch","requestBody":{"content":{"application/json":{"schema":{"type":"object","required":["ops"],"properties":{"note":{"type":"string"},"ops":{"type":"array","items":{"oneOf":[{"type":"object","required":["op","data"],"properties":{"data":{"$ref":"#/components/schemas/XBuyListNew"},"op":{"type":"string","enum":["create"]},"ref":{"type":"string"}}},{"type":"object","required":["op","id","patch"],"properties":{"expect":{"type":"object","description":"Field values the stored record must have."},"id":{"type":"string"},"op":{"type":"string","enum":["update"]},"patch":{"$ref":"#/components/schemas/XBuyListPatch"}}},{"type":"object","required":["op","id"],"properties":{"expect":{"type":"object","description":"Field values the stored record must have."},"id":{"type":"string"},"op":{"type":"string","enum":["delete"]}}}]},"maxItems":100,"minItems":1}}}}},"required":true},"responses":{"200":{"description":"One result per op","content":{"application/json":{"schema":{"type":"object","required":["results"],"properties":{"results":{"type":"array","items":{"type":"object","required":["op","item"],"properties":{"item":{"oneOf":[{"$ref":"#/components/schemas/XBuyList"},{"type":"null"}]},"op":{"type":"string"}}}}}}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}}},"/api/v1/x/buy-list/_query":{"post":{"tags":["x.buy-list"],"summary":"Query Buy list records","description":"Conditions are ANDed; the page continues with next_cursor.","operationId":"x.buy-list.query","requestBody":{"content":{"application/json":{"schema":{"type":"object","properties":{"cursor":{"type":"string"},"limit":{"type":"integer","maximum":200,"minimum":1},"q":{"type":"string"},"sort":{"type":"string"},"where":{"type":"array","items":{"type":"object","required":["field","op"],"properties":{"field":{"type":"string"},"op":{"type":"string","enum":["eq","ne","lt","lte","gt","gte","in","contains","starts_with","is_null","not_null"]},"value":{"type":["object","array","string","number","boolean","null"],"description":"The operand; an array for in."}}}}}}}},"required":true},"responses":{"200":{"description":"A page of records","content":{"application/json":{"schema":{"type":"object","required":["items","next_cursor"],"properties":{"items":{"type":"array","items":{"$ref":"#/components/schemas/XBuyList"}},"next_cursor":{"type":["string","null"]}}}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}}},"/api/v1/x/buy-list/{id}":{"parameters":[{"name":"id","in":"path","required":true,"schema":{"type":"string","format":"uuid"}}],"get":{"tags":["x.buy-list"],"summary":"Get one Buy list record","description":"","operationId":"x.buy-list.get","responses":{"200":{"description":"The record","content":{"application/json":{"schema":{"$ref":"#/components/schemas/XBuyList"}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}},"patch":{"tags":["x.buy-list"],"summary":"Update a Buy list record","description":"Sets the given fields; null clears an optional one. Rules: unique by_item (item, part); never changes once set: part; status starts as draft; status moves only draft → sent, sent → done; records are never deleted; serial is assigned by the server as B-{n}.","operationId":"x.buy-list.update","requestBody":{"content":{"application/json":{"schema":{"$ref":"#/components/schemas/XBuyListPatch"}}},"required":true},"responses":{"200":{"description":"The record","content":{"application/json":{"schema":{"$ref":"#/components/schemas/XBuyList"}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}}},"/api/v1/x/log":{"get":{"tags":["x.log"],"summary":"List Log records","description":"Newest first. Filter by equality with ?<field>=<value> on line; sort with ?sort=<field> or ?sort=-<field>; search text with ?q=.","operationId":"x.log.list","parameters":[{"name":"limit","in":"query","required":false,"schema":{"type":"integer","maximum":200,"minimum":1}},{"name":"cursor","in":"query","required":false,"schema":{"type":"string"}},{"name":"sort","in":"query","description":"A field, or -field for descending.","required":false,"schema":{"type":"string"}},{"name":"q","in":"query","description":"Case-insensitive text search.","required":false,"schema":{"type":"string"}},{"name":"line","in":"query","required":false,"schema":{"type":"string"}}],"responses":{"200":{"description":"A page of records","content":{"application/json":{"schema":{"type":"object","required":["items","next_cursor"],"properties":{"items":{"type":"array","items":{"$ref":"#/components/schemas/XLog"}},"next_cursor":{"type":["string","null"]}}}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}},"post":{"tags":["x.log"],"summary":"Create a Log record","description":"Rules: records are never updated or deleted.","operationId":"x.log.create","requestBody":{"content":{"application/json":{"schema":{"$ref":"#/components/schemas/XLogNew"}}},"required":true},"responses":{"201":{"description":"The new record","content":{"application/json":{"schema":{"$ref":"#/components/schemas/XLog"}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}}},"/api/v1/x/log/_batch":{"post":{"tags":["x.log"],"summary":"Write many Log records at once","description":"Runs 1-100 ops in one transaction: all succeed or none does. Rules: records are never updated or deleted.","operationId":"x.log.batch","requestBody":{"content":{"application/json":{"schema":{"type":"object","required":["ops"],"properties":{"note":{"type":"string"},"ops":{"type":"array","items":{"oneOf":[{"type":"object","required":["op","data"],"properties":{"data":{"$ref":"#/components/schemas/XLogNew"},"op":{"type":"string","enum":["create"]},"ref":{"type":"string"}}},{"type":"object","required":["op","id","patch"],"properties":{"expect":{"type":"object","description":"Field values the stored record must have."},"id":{"type":"string"},"op":{"type":"string","enum":["update"]},"patch":{"$ref":"#/components/schemas/XLogPatch"}}},{"type":"object","required":["op","id"],"properties":{"expect":{"type":"object","description":"Field values the stored record must have."},"id":{"type":"string"},"op":{"type":"string","enum":["delete"]}}}]},"maxItems":100,"minItems":1}}}}},"required":true},"responses":{"200":{"description":"One result per op","content":{"application/json":{"schema":{"type":"object","required":["results"],"properties":{"results":{"type":"array","items":{"type":"object","required":["op","item"],"properties":{"item":{"oneOf":[{"$ref":"#/components/schemas/XLog"},{"type":"null"}]},"op":{"type":"string"}}}}}}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}}},"/api/v1/x/log/_query":{"post":{"tags":["x.log"],"summary":"Query Log records","description":"Conditions are ANDed; the page continues with next_cursor.","operationId":"x.log.query","requestBody":{"content":{"application/json":{"schema":{"type":"object","properties":{"cursor":{"type":"string"},"limit":{"type":"integer","maximum":200,"minimum":1},"q":{"type":"string"},"sort":{"type":"string"},"where":{"type":"array","items":{"type":"object","required":["field","op"],"properties":{"field":{"type":"string"},"op":{"type":"string","enum":["eq","ne","lt","lte","gt","gte","in","contains","starts_with","is_null","not_null"]},"value":{"type":["object","array","string","number","boolean","null"],"description":"The operand; an array for in."}}}}}}}},"required":true},"responses":{"200":{"description":"A page of records","content":{"application/json":{"schema":{"type":"object","required":["items","next_cursor"],"properties":{"items":{"type":"array","items":{"$ref":"#/components/schemas/XLog"}},"next_cursor":{"type":["string","null"]}}}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}}},"/api/v1/x/log/{id}":{"parameters":[{"name":"id","in":"path","required":true,"schema":{"type":"string","format":"uuid"}}],"get":{"tags":["x.log"],"summary":"Get one Log record","description":"","operationId":"x.log.get","responses":{"200":{"description":"The record","content":{"application/json":{"schema":{"$ref":"#/components/schemas/XLog"}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}}},"/api/v1/x/parts":{"get":{"tags":["x.parts"],"summary":"List Parts records","description":"Newest first. Filter by equality with ?<field>=<value> on code, day, kind, name, notes, ok, owner, parent, qty, weight, when; sort with ?sort=<field> or ?sort=-<field>; search text with ?q=.","operationId":"x.parts.list","parameters":[{"name":"limit","in":"query","required":false,"schema":{"type":"integer","maximum":200,"minimum":1}},{"name":"cursor","in":"query","required":false,"schema":{"type":"string"}},{"name":"sort","in":"query","description":"A field, or -field for descending.","required":false,"schema":{"type":"string"}},{"name":"q","in":"query","description":"Case-insensitive text search.","required":false,"schema":{"type":"string"}},{"name":"code","in":"query","required":false,"schema":{"type":"string","readOnly":true,"maxLength":20}},{"name":"day","in":"query","required":false,"schema":{"type":"string","format":"date"}},{"name":"kind","in":"query","required":false,"schema":{"type":"string","enum":["a","b"]}},{"name":"name","in":"query","required":false,"schema":{"type":"string"}},{"name":"notes","in":"query","required":false,"schema":{"type":"string","maxLength":9}},{"name":"ok","in":"query","required":false,"schema":{"type":"boolean"}},{"name":"owner","in":"query","required":false,"schema":{"type":"string","format":"uuid","description":"The id of a person."}},{"name":"parent","in":"query","required":false,"schema":{"type":"string","format":"uuid","description":"The id of a parts record."}},{"name":"qty","in":"query","required":false,"schema":{"type":"integer","format":"int64","maximum":9,"minimum":0}},{"name":"weight","in":"query","required":false,"schema":{"type":"number","maximum":2.5,"minimum":0.5}},{"name":"when","in":"query","required":false,"schema":{"type":"string","format":"date-time"}}],"responses":{"200":{"description":"A page of records","content":{"application/json":{"schema":{"type":"object","required":["items","next_cursor"],"properties":{"items":{"type":"array","items":{"$ref":"#/components/schemas/XParts"}},"next_cursor":{"type":["string","null"]}}}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}},"post":{"tags":["x.parts"],"summary":"Create a Parts record","description":"Rules: code is assigned by the server as P-{n}.","operationId":"x.parts.create","requestBody":{"content":{"application/json":{"schema":{"$ref":"#/components/schemas/XPartsNew"}}},"required":true},"responses":{"201":{"description":"The new record","content":{"application/json":{"schema":{"$ref":"#/components/schemas/XParts"}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}}},"/api/v1/x/parts/_batch":{"post":{"tags":["x.parts"],"summary":"Write many Parts records at once","description":"Runs 1-100 ops in one transaction: all succeed or none does. Rules: code is assigned by the server as P-{n}.","operationId":"x.parts.batch","requestBody":{"content":{"application/json":{"schema":{"type":"object","required":["ops"],"properties":{"note":{"type":"string"},"ops":{"type":"array","items":{"oneOf":[{"type":"object","required":["op","data"],"properties":{"data":{"$ref":"#/components/schemas/XPartsNew"},"op":{"type":"string","enum":["create"]},"ref":{"type":"string"}}},{"type":"object","required":["op","id","patch"],"properties":{"expect":{"type":"object","description":"Field values the stored record must have."},"id":{"type":"string"},"op":{"type":"string","enum":["update"]},"patch":{"$ref":"#/components/schemas/XPartsPatch"}}},{"type":"object","required":["op","id"],"properties":{"expect":{"type":"object","description":"Field values the stored record must have."},"id":{"type":"string"},"op":{"type":"string","enum":["delete"]}}}]},"maxItems":100,"minItems":1}}}}},"required":true},"responses":{"200":{"description":"One result per op","content":{"application/json":{"schema":{"type":"object","required":["results"],"properties":{"results":{"type":"array","items":{"type":"object","required":["op","item"],"properties":{"item":{"oneOf":[{"$ref":"#/components/schemas/XParts"},{"type":"null"}]},"op":{"type":"string"}}}}}}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}}},"/api/v1/x/parts/_query":{"post":{"tags":["x.parts"],"summary":"Query Parts records","description":"Conditions are ANDed; the page continues with next_cursor.","operationId":"x.parts.query","requestBody":{"content":{"application/json":{"schema":{"type":"object","properties":{"cursor":{"type":"string"},"limit":{"type":"integer","maximum":200,"minimum":1},"q":{"type":"string"},"sort":{"type":"string"},"where":{"type":"array","items":{"type":"object","required":["field","op"],"properties":{"field":{"type":"string"},"op":{"type":"string","enum":["eq","ne","lt","lte","gt","gte","in","contains","starts_with","is_null","not_null"]},"value":{"type":["object","array","string","number","boolean","null"],"description":"The operand; an array for in."}}}}}}}},"required":true},"responses":{"200":{"description":"A page of records","content":{"application/json":{"schema":{"type":"object","required":["items","next_cursor"],"properties":{"items":{"type":"array","items":{"$ref":"#/components/schemas/XParts"}},"next_cursor":{"type":["string","null"]}}}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}}},"/api/v1/x/parts/{id}":{"parameters":[{"name":"id","in":"path","required":true,"schema":{"type":"string","format":"uuid"}}],"get":{"tags":["x.parts"],"summary":"Get one Parts record","description":"","operationId":"x.parts.get","responses":{"200":{"description":"The record","content":{"application/json":{"schema":{"$ref":"#/components/schemas/XParts"}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}},"delete":{"tags":["x.parts"],"summary":"Delete a Parts record","description":"Rules: code is assigned by the server as P-{n}.","operationId":"x.parts.delete","responses":{"204":{"description":"Deleted"},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}},"patch":{"tags":["x.parts"],"summary":"Update a Parts record","description":"Sets the given fields; null clears an optional one. Rules: code is assigned by the server as P-{n}.","operationId":"x.parts.update","requestBody":{"content":{"application/json":{"schema":{"$ref":"#/components/schemas/XPartsPatch"}}},"required":true},"responses":{"200":{"description":"The record","content":{"application/json":{"schema":{"$ref":"#/components/schemas/XParts"}}}},"default":{"description":"Error: {\"error\": {\"code\", \"message\", \"hint\"}}"}}}}},"components":{"schemas":{"XBuyList":{"type":"object","description":"Buy list — Things to buy.\nNow \"soon\".","required":["created_at","created_by","id","updated_at","updated_by","big","count","due","item","meta","owner","part","serial","status","tags"],"properties":{"big":{"type":["number","null"],"maximum":1000000000000000,"minimum":1},"count":{"type":"integer","format":"int64","minimum":-5},"created_at":{"type":"string","format":"date-time"},"created_by":{"type":["string","null"],"format":"uuid"},"due":{"type":"string","format":"date"},"id":{"type":"string","format":"uuid"},"item":{"type":"string","description":"Item — What to buy","maxLength":80},"meta":{"type":["object","array","string","number","boolean","null"],"description":"Anything"},"owner":{"type":["string","null"],"format":"uuid","description":"Owner"},"part":{"type":["string","null"],"format":"uuid","description":"The part"},"serial":{"type":["string","null"],"readOnly":true},"status":{"type":"string","enum":["draft","sent","done"]},"tags":{"type":["array","null"],"items":{"type":"string","enum":["x","y"]},"description":"Tags"},"updated_at":{"type":"string","format":"date-time"},"updated_by":{"type":["string","null"],"format":"uuid"}}},"XBuyListNew":{"type":"object","required":["count","item"],"properties":{"big":{"type":"number","maximum":1000000000000000,"minimum":1},"count":{"type":"integer","format":"int64","minimum":-5},"due":{"type":"string","format":"date"},"id":{"type":"string","format":"uuid","description":"A version 7 UUID; the server picks one when absent."},"item":{"type":"string","description":"Item — What to buy","maxLength":80},"meta":{"type":["object","array","string","number","boolean","null"],"description":"Anything"},"owner":{"type":"string","format":"uuid","description":"Owner"},"part":{"type":"string","format":"uuid","description":"The part"},"status":{"type":"string","enum":["draft","sent","done"]},"tags":{"type":"array","items":{"type":"string","enum":["x","y"]},"description":"Tags"}}},"XBuyListPatch":{"type":"object","properties":{"big":{"type":["number","null"],"maximum":1000000000000000,"minimum":1},"count":{"type":"integer","format":"int64","minimum":-5},"due":{"type":"string","format":"date"},"item":{"type":"string","description":"Item — What to buy","maxLength":80},"meta":{"type":["object","array","string","number","boolean","null"],"description":"Anything"},"owner":{"type":["string","null"],"format":"uuid","description":"Owner"},"part":{"type":["string","null"],"format":"uuid","description":"The part"},"status":{"type":"string","enum":["draft","sent","done"]},"tags":{"type":["array","null"],"items":{"type":"string","enum":["x","y"]},"description":"Tags"}}},"XLog":{"type":"object","description":"Log — ","required":["created_at","created_by","id","updated_at","updated_by","line"],"properties":{"created_at":{"type":"string","format":"date-time"},"created_by":{"type":["string","null"],"format":"uuid"},"id":{"type":"string","format":"uuid"},"line":{"type":["string","null"]},"updated_at":{"type":"string","format":"date-time"},"updated_by":{"type":["string","null"],"format":"uuid"}}},"XLogNew":{"type":"object","properties":{"id":{"type":"string","format":"uuid","description":"A version 7 UUID; the server picks one when absent."},"line":{"type":"string"}}},"XLogPatch":{"type":"object","properties":{"line":{"type":["string","null"]}}},"XParts":{"type":"object","description":"Parts — ","required":["created_at","created_by","id","updated_at","updated_by","code","data","day","kind","name","notes","ok","owner","parent","qty","tags","weight","when"],"properties":{"code":{"type":["string","null"],"readOnly":true,"maxLength":20},"created_at":{"type":"string","format":"date-time"},"created_by":{"type":["string","null"],"format":"uuid"},"data":{"type":["object","array","string","number","boolean","null"]},"day":{"type":["string","null"],"format":"date"},"id":{"type":"string","format":"uuid"},"kind":{"type":["string","null"],"enum":["a","b"]},"name":{"type":"string","description":"Name"},"notes":{"type":["string","null"],"maxLength":9},"ok":{"type":["boolean","null"]},"owner":{"type":["string","null"],"format":"uuid","description":"The id of a person."},"parent":{"type":["string","null"],"format":"uuid","description":"The id of a parts record."},"qty":{"type":"integer","format":"int64","maximum":9,"minimum":0},"tags":{"type":["array","null"],"items":{"type":"string"}},"updated_at":{"type":"string","format":"date-time"},"updated_by":{"type":["string","null"],"format":"uuid"},"weight":{"type":["number","null"],"maximum":2.5,"minimum":0.5},"when":{"type":["string","null"],"format":"date-time"}}},"XPartsNew":{"type":"object","required":["name"],"properties":{"data":{"type":["object","array","string","number","boolean","null"]},"day":{"type":"string","format":"date"},"id":{"type":"string","format":"uuid","description":"A version 7 UUID; the server picks one when absent."},"kind":{"type":"string","enum":["a","b"]},"name":{"type":"string","description":"Name"},"notes":{"type":"string","maxLength":9},"ok":{"type":"boolean"},"owner":{"type":"string","format":"uuid","description":"The id of a person."},"parent":{"type":"string","format":"uuid","description":"The id of a parts record."},"qty":{"type":"integer","format":"int64","maximum":9,"minimum":0},"tags":{"type":"array","items":{"type":"string"}},"weight":{"type":"number","maximum":2.5,"minimum":0.5},"when":{"type":"string","format":"date-time"}}},"XPartsPatch":{"type":"object","properties":{"data":{"type":["object","array","string","number","boolean","null"]},"day":{"type":["string","null"],"format":"date"},"kind":{"type":["string","null"],"enum":["a","b"]},"name":{"type":"string","description":"Name"},"notes":{"type":["string","null"],"maxLength":9},"ok":{"type":["boolean","null"]},"owner":{"type":["string","null"],"format":"uuid","description":"The id of a person."},"parent":{"type":["string","null"],"format":"uuid","description":"The id of a parts record."},"qty":{"type":"integer","format":"int64","maximum":9,"minimum":0},"tags":{"type":["array","null"],"items":{"type":"string"}},"weight":{"type":["number","null"],"maximum":2.5,"minimum":0.5},"when":{"type":["string","null"],"format":"date-time"}}}}}};
