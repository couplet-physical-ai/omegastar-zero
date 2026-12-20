import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { F64, f64, parseJson } from "./json.ts";
import {
  compareKeys,
  emptyOpenApi,
  mergeOpenApi,
  newOpenApi,
  normalizeOpenApi,
  type OpenApi,
  openApiValue,
  serializeOpenApi,
  serializeValue,
} from "./openapi.ts";

// Each case starts from `base` (null: newOpenApi("Test API", "1.2.3")) and merges `docs` into it in order.
// The expected bytes come from utoipa 6.0.0 itself: the same JSON read into `utoipa::openapi::OpenApi`,
// merged with `OpenApi::merge` and written with `serde_json::to_string`.
const fragment = (rest: Record<string, unknown>) => ({ openapi: "3.1.0", info: { title: "M", version: "0" }, paths: {}, ...rest });

const ok = (description: string) => ({ description });

const cases: { name: string; base: unknown; docs: unknown[] }[] = [
  {
    name: "overlapping paths",
    base: null,
    docs: [
      fragment({
        paths: {
          "/api/v1/b": { post: { operationId: "b.create", responses: { "201": ok("made") } } },
          "/api/v1/a/{id}": {
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            get: { operationId: "a.get", responses: { "200": ok("ok") } },
          },
        },
      }),
      fragment({
        paths: {
          "/api/v1/a/{id}": {
            summary: "dropped with the item",
            parameters: [{ name: "other", in: "query", required: false }],
            get: { operationId: "a.get_again", responses: {} },
            delete: { operationId: "a.delete", "x-omz-destructive": true, responses: { "204": ok("gone") } },
            additionalOperations: { COPY: { operationId: "a.copy", responses: {} } },
          },
          "/api/v1/a": { get: { operationId: "a.list", responses: {} } },
          "/api/v1/B": { get: { operationId: "B.upper", responses: {} } },
        },
      }),
      fragment({
        paths: {
          "/api/v1/a/{id}": {
            put: { operationId: "a.put", responses: {} },
            additionalOperations: {
              COPY: { operationId: "a.copy_again", responses: {} },
              MOVE: { operationId: "a.move", responses: {} },
            },
          },
        },
      }),
    ],
  },
  {
    name: "components",
    base: null,
    docs: [
      fragment({
        components: {
          schemas: { B: { type: "string" }, A: { type: "object", properties: { x: { type: "integer" } } } },
          responses: { R: ok("first") },
          securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
          parameters: { P: { name: "p", in: "query", required: false } },
        },
      }),
      fragment({
        components: {
          schemas: { A: { type: "integer" }, C: { type: "boolean" } },
          responses: { R: ok("second"), S: ok("s") },
          securitySchemes: { bearer: { type: "http", scheme: "basic" }, key: { type: "apiKey", in: "header", name: "k" } },
          examples: { E: { value: 1 } },
        },
      }),
    ],
  },
  {
    name: "components kept on the base",
    base: fragment({ components: { parameters: { P: { name: "p", in: "query", required: true } } } }),
    docs: [fragment({ components: { parameters: { Q: { name: "q", in: "query", required: true } }, schemas: { S: { type: "string" } } } })],
  },
  {
    name: "empty lists and components still count",
    base: null,
    docs: [fragment({ components: {}, servers: [], security: [], tags: [] })],
  },
  {
    name: "tags servers security",
    base: null,
    docs: [
      fragment({
        tags: [{ name: "a" }, { name: "b", description: "B" }],
        servers: [{ url: "/" }],
        security: [{ bearer: [] }],
      }),
      fragment({
        tags: [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "c" }, { name: "a", "x-k": 1 }],
        servers: [{ url: "/" }, { url: "/v2", description: "two" }, { url: "/v2", description: "two" }],
        security: [{ bearer: [] }, { key: ["read"] }, {}, { bearer: ["x"] }],
      }),
      fragment({ tags: [] }),
    ],
  },
  {
    name: "what is never merged",
    base: null,
    docs: [
      fragment({
        info: { title: "Other", version: "9", description: "d" },
        externalDocs: { url: "https://example.invalid" },
        webhooks: { hook: { post: { responses: {} } } },
        jsonSchemaDialect: "https://example.invalid/dialect",
        $schema: "https://example.invalid/schema",
        $self: "https://example.invalid/self",
        "x-root": true,
      }),
    ],
  },
  {
    name: "round trip of a rich document",
    base: {
      "x-root": { b: 1, a: 2 },
      unknownRoot: 5,
      tags: [{ "x-t": 1, externalDocs: { url: "u" }, name: "people", description: "People", kind: "nav", parent: "p", summary: "s" }],
      paths: {
        "/z": { get: { responses: { "200": ok("z") } } },
        "/api/v1/people/{id}": {
          "x-item": true,
          parameters: [{ schema: { format: "uuid", type: "string" }, required: true, in: "path", name: "id", unknown: 1 }],
          patch: {
            "x-omz-destructive": true,
            "x-a": [{ z: 1, a: 2 }],
            responses: {
              default: { description: "error", "x-r": 1, summary: "s" },
              "404": { $ref: "#/components/responses/NotFound" },
              "200": {
                links: { L: { parameters: { id: "$response.body#/id" }, operationId: "people.get", description: "d" } },
                content: {
                  "text/plain": { schema: { type: "string" } },
                  "application/json": {
                    example: { z: 1, a: [{ d: 1, c: 2 }] },
                    schema: { $ref: "#/components/schemas/Person" },
                  },
                },
                headers: {
                  "X-B": { schema: { type: "integer" }, description: "b" },
                  "X-A": { description: "a", schema: { type: "string" }, deprecated: false, "x-h": 1 },
                },
                description: "OK",
              },
            },
            requestBody: {
              required: true,
              content: {
                "multipart/form-data": {
                  encoding: { file: { headers: {}, contentType: "image/png", style: "form" } },
                  schema: { type: "object", properties: { file: { type: "string", format: "binary" } } },
                },
                "application/json": { schema: { $ref: "#/components/schemas/Person", description: "desc", title: "t" } },
              },
              description: "Patch",
              "x-b": 1,
            },
            operationId: "people.update",
            parameters: [
              { $ref: "#/components/parameters/Fields" },
              { example: "x", allowReserved: false, explode: true, style: "form", deprecated: true, required: false, in: "query", name: "q", description: "Q" },
            ],
            deprecated: false,
            security: [{ b: [], a: ["x"] }],
            tags: ["people"],
            description: "Update.",
            summary: "Update a person",
            externalDocs: { description: "d", url: "https://example.invalid" },
            callbacks: { onEvent: { "{$request.body#/url}": { post: { responses: { "200": ok("ok") } } } } },
            servers: [{ variables: { v: { enum: ["1"], default: "1", description: "V" } }, url: "/{v}", name: "n" }],
          },
          get: { responses: {}, summary: "Read", operationId: "people.get" },
          description: "item",
          summary: "Person",
          servers: [{ url: "/item" }],
        },
      },
      components: {
        headers: { H: { schema: { type: "string" } } },
        requestBodies: { RB: { content: { "application/json": { schema: { type: "object" } } } } },
        examples: { E: { value: { b: 1, a: 2 }, summary: "s", externalValue: "e", description: "d" } },
        parameters: { Fields: { name: "fields", in: "query", required: false, schema: { type: "array", items: { type: "string" } } } },
        responses: { NotFound: { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } } },
        securitySchemes: {
          oauth: {
            type: "oauth2",
            flows: { password: { scopes: { b: "B", a: "A" }, tokenUrl: "/t", refreshUrl: "/r" }, implicit: { authorizationUrl: "/a", scopes: {} } },
            description: "o",
          },
          key: { name: "k", in: "header", type: "apiKey", description: "K" },
          jwt: { bearerFormat: "JWT", scheme: "bearer", type: "http" },
          oidc: { openIdConnectUrl: "/o", type: "openIdConnect" },
        },
        schemas: {
          Tuple: { type: "array", items: false, prefixItems: [{ type: "string" }], description: "t" },
          Ref: { type: "object", properties: { id: { type: "string" } } },
          Disc: {
            oneOf: [{ $ref: "#/components/schemas/Ref" }, { type: "string" }],
            discriminator: { mapping: { b: "#/B", a: "#/A" }, propertyName: "kind" },
            description: "d",
            title: "Disc",
          },
          Person: {
            "x-s": 1,
            required: ["name", "id"],
            properties: {
              name: { maxLength: 10, minLength: 1, type: "string", pattern: "^a" },
              id: { type: "string", format: "uuid", readOnly: true },
              tags: { items: { type: "string" }, type: "array", uniqueItems: true, minItems: 1, maxItems: 5, description: "tags" },
              kind: { enum: ["a", "b"], type: "string", default: "a", example: "b" },
              maybe: { oneOf: [{ type: "null" }, { $ref: "#/components/schemas/Ref" }] },
              both: { allOf: [{ $ref: "#/components/schemas/Ref" }], description: "both" },
              any: { anyOf: [{ type: "integer", minimum: 0, maximum: 10, multipleOf: 2 }], description: "any" },
              extra: { type: "object", additionalProperties: { type: "string" }, propertyNames: { type: "string" }, maxProperties: 3, minProperties: 1 },
              free: { type: "object", additionalProperties: true },
              anything: { type: null },
              nums: { type: ["integer", "null"], format: "int64", exclusiveMinimum: 0, exclusiveMaximum: 99 },
              flag: { type: "boolean", deprecated: true, writeOnly: true },
              file: { type: "string", contentMediaType: "image/png", contentEncoding: "base64", "x-f": "f" },
              titled: { title: "T", type: "string", description: "d", examples: ["x"] },
              nested: { type: "object", properties: { "2": { type: "string" }, "10": { type: "string" }, b: { type: "string" }, a: { type: "string" } } },
            },
            type: "object",
            description: "A person",
            title: "Person",
          },
        },
      },
      servers: [{ url: "/", description: "here" }],
      externalDocs: { url: "https://example.invalid/docs" },
      security: [{ jwt: [] }],
      info: {
        version: "1.0.0",
        license: { identifier: "MIT", name: "MIT" },
        contact: { email: "a@example.invalid", name: "A", url: "https://example.invalid" },
        description: "D",
        title: "Test",
        termsOfService: "tos",
        "x-info": 1,
      },
      openapi: "3.1.0",
      jsonSchemaDialect: "https://example.invalid/dialect",
      $schema: "https://example.invalid/schema",
      webhooks: { newThing: { post: { responses: { "200": ok("ok") } } } },
    },
    docs: [],
  },
];

/** What utoipa 6.0.0 and serde_json write for each case (from a throwaway Rust check). */
const fromUtoipa = [
  "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"Test API\",\"version\":\"1.2.3\"},\"paths\":{\"/api/v1/B\":{\"get\":{\"operationId\":\"B.upper\",\"responses\":{}}},\"/api/v1/a\":{\"get\":{\"operationId\":\"a.list\",\"responses\":{}}},\"/api/v1/a/{id}\":{\"parameters\":[{\"name\":\"id\",\"in\":\"path\",\"required\":true,\"schema\":{\"type\":\"string\"}}],\"get\":{\"operationId\":\"a.get\",\"responses\":{\"200\":{\"description\":\"ok\"}}},\"put\":{\"operationId\":\"a.put\",\"responses\":{}},\"delete\":{\"operationId\":\"a.delete\",\"responses\":{\"204\":{\"description\":\"gone\"}},\"x-omz-destructive\":true},\"additionalOperations\":{\"COPY\":{\"operationId\":\"a.copy\",\"responses\":{}},\"MOVE\":{\"operationId\":\"a.move\",\"responses\":{}}}},\"/api/v1/b\":{\"post\":{\"operationId\":\"b.create\",\"responses\":{\"201\":{\"description\":\"made\"}}}}}}",
  "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"Test API\",\"version\":\"1.2.3\"},\"paths\":{},\"components\":{\"schemas\":{\"A\":{\"type\":\"object\",\"properties\":{\"x\":{\"type\":\"integer\"}}},\"B\":{\"type\":\"string\"},\"C\":{\"type\":\"boolean\"}},\"responses\":{\"R\":{\"description\":\"first\"},\"S\":{\"description\":\"s\"}},\"securitySchemes\":{\"bearer\":{\"type\":\"http\",\"scheme\":\"bearer\",\"bearerFormat\":\"JWT\"},\"key\":{\"type\":\"apiKey\",\"in\":\"header\",\"name\":\"k\"}}}}",
  "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"M\",\"version\":\"0\"},\"paths\":{},\"components\":{\"schemas\":{\"S\":{\"type\":\"string\"}},\"parameters\":{\"P\":{\"name\":\"p\",\"in\":\"query\",\"required\":true}}}}",
  "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"Test API\",\"version\":\"1.2.3\"},\"servers\":[],\"paths\":{},\"components\":{},\"security\":[],\"tags\":[]}",
  "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"Test API\",\"version\":\"1.2.3\"},\"servers\":[{\"url\":\"/\"},{\"url\":\"/v2\",\"description\":\"two\"},{\"url\":\"/v2\",\"description\":\"two\"}],\"paths\":{},\"security\":[{\"bearer\":[]},{\"key\":[\"read\"]},{},{\"bearer\":[\"x\"]}],\"tags\":[{\"name\":\"a\"},{\"name\":\"b\",\"description\":\"B\"},{\"name\":\"b\"},{\"name\":\"c\"},{\"name\":\"c\"},{\"name\":\"a\",\"x-k\":1}]}",
  "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"Test API\",\"version\":\"1.2.3\"},\"paths\":{}}",
  "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"Test\",\"description\":\"D\",\"termsOfService\":\"tos\",\"contact\":{\"name\":\"A\",\"url\":\"https://example.invalid\",\"email\":\"a@example.invalid\"},\"license\":{\"name\":\"MIT\",\"identifier\":\"MIT\"},\"version\":\"1.0.0\",\"x-info\":1},\"servers\":[{\"url\":\"/\",\"description\":\"here\"}],\"paths\":{\"/api/v1/people/{id}\":{\"summary\":\"Person\",\"description\":\"item\",\"servers\":[{\"url\":\"/item\"}],\"parameters\":[{\"name\":\"id\",\"in\":\"path\",\"required\":true,\"schema\":{\"type\":\"string\",\"format\":\"uuid\"}}],\"get\":{\"summary\":\"Read\",\"operationId\":\"people.get\",\"responses\":{}},\"patch\":{\"tags\":[\"people\"],\"summary\":\"Update a person\",\"description\":\"Update.\",\"operationId\":\"people.update\",\"externalDocs\":{\"url\":\"https://example.invalid\",\"description\":\"d\"},\"parameters\":[{\"$ref\":\"#/components/parameters/Fields\"},{\"name\":\"q\",\"in\":\"query\",\"description\":\"Q\",\"required\":false,\"deprecated\":true,\"style\":\"form\",\"explode\":true,\"allowReserved\":false,\"example\":\"x\"}],\"requestBody\":{\"description\":\"Patch\",\"content\":{\"application/json\":{\"schema\":{\"$ref\":\"#/components/schemas/Person\",\"description\":\"desc\",\"title\":\"t\"}},\"multipart/form-data\":{\"schema\":{\"type\":\"object\",\"properties\":{\"file\":{\"type\":\"string\",\"format\":\"binary\"}}},\"encoding\":{\"file\":{\"contentType\":\"image/png\",\"style\":\"form\"}}}},\"required\":true,\"x-b\":1},\"responses\":{\"200\":{\"description\":\"OK\",\"headers\":{\"X-A\":{\"schema\":{\"type\":\"string\"},\"description\":\"a\",\"deprecated\":false,\"x-h\":1},\"X-B\":{\"schema\":{\"type\":\"integer\"},\"description\":\"b\"}},\"content\":{\"text/plain\":{\"schema\":{\"type\":\"string\"}},\"application/json\":{\"schema\":{\"$ref\":\"#/components/schemas/Person\"},\"example\":{\"a\":[{\"c\":2,\"d\":1}],\"z\":1}}},\"links\":{\"L\":{\"operationId\":\"people.get\",\"parameters\":{\"id\":\"$response.body#/id\"},\"description\":\"d\"}}},\"404\":{\"$ref\":\"#/components/responses/NotFound\"},\"default\":{\"summary\":\"s\",\"description\":\"error\",\"x-r\":1}},\"callbacks\":{\"onEvent\":{\"{$request.body#/url}\":{\"post\":{\"responses\":{\"200\":{\"description\":\"ok\"}}}}}},\"deprecated\":false,\"security\":[{\"a\":[\"x\"],\"b\":[]}],\"servers\":[{\"url\":\"/{v}\",\"name\":\"n\",\"variables\":{\"v\":{\"default\":\"1\",\"description\":\"V\",\"enum\":[\"1\"]}}}],\"x-a\":[{\"a\":2,\"z\":1}],\"x-omz-destructive\":true},\"x-item\":true},\"/z\":{\"get\":{\"responses\":{\"200\":{\"description\":\"z\"}}}}},\"webhooks\":{\"newThing\":{\"post\":{\"responses\":{\"200\":{\"description\":\"ok\"}}}}},\"components\":{\"schemas\":{\"Disc\":{\"oneOf\":[{\"$ref\":\"#/components/schemas/Ref\"},{\"type\":\"string\"}],\"title\":\"Disc\",\"description\":\"d\",\"discriminator\":{\"propertyName\":\"kind\",\"mapping\":{\"a\":\"#/A\",\"b\":\"#/B\"}}},\"Person\":{\"type\":\"object\",\"title\":\"Person\",\"description\":\"A person\",\"required\":[\"name\",\"id\"],\"properties\":{\"any\":{\"anyOf\":[{\"type\":\"integer\",\"multipleOf\":2,\"maximum\":10,\"minimum\":0}],\"description\":\"any\"},\"anything\":{},\"both\":{\"allOf\":[{\"$ref\":\"#/components/schemas/Ref\"}],\"description\":\"both\"},\"extra\":{\"type\":\"object\",\"additionalProperties\":{\"type\":\"string\"},\"propertyNames\":{\"type\":\"string\"},\"maxProperties\":3,\"minProperties\":1},\"file\":{\"type\":\"string\",\"x-f\":\"f\",\"contentEncoding\":\"base64\",\"contentMediaType\":\"image/png\"},\"flag\":{\"type\":\"boolean\",\"deprecated\":true,\"writeOnly\":true},\"free\":{\"type\":\"object\",\"additionalProperties\":true},\"id\":{\"type\":\"string\",\"format\":\"uuid\",\"readOnly\":true},\"kind\":{\"type\":\"string\",\"default\":\"a\",\"enum\":[\"a\",\"b\"],\"example\":\"b\"},\"maybe\":{\"oneOf\":[{\"type\":\"null\"},{\"$ref\":\"#/components/schemas/Ref\"}]},\"name\":{\"type\":\"string\",\"maxLength\":10,\"minLength\":1,\"pattern\":\"^a\"},\"nested\":{\"type\":\"object\",\"properties\":{\"10\":{\"type\":\"string\"},\"2\":{\"type\":\"string\"},\"a\":{\"type\":\"string\"},\"b\":{\"type\":\"string\"}}},\"nums\":{\"type\":[\"integer\",\"null\"],\"format\":\"int64\",\"exclusiveMaximum\":99,\"exclusiveMinimum\":0},\"tags\":{\"type\":\"array\",\"items\":{\"type\":\"string\"},\"description\":\"tags\",\"maxItems\":5,\"minItems\":1,\"uniqueItems\":true},\"titled\":{\"type\":\"string\",\"title\":\"T\",\"description\":\"d\",\"examples\":[\"x\"]}},\"x-s\":1},\"Ref\":{\"type\":\"object\",\"properties\":{\"id\":{\"type\":\"string\"}}},\"Tuple\":{\"type\":\"array\",\"items\":false,\"prefixItems\":[{\"type\":\"string\"}],\"description\":\"t\"}},\"responses\":{\"NotFound\":{\"description\":\"Not found\",\"content\":{\"application/json\":{\"schema\":{\"$ref\":\"#/components/schemas/Error\"}}}}},\"parameters\":{\"Fields\":{\"name\":\"fields\",\"in\":\"query\",\"required\":false,\"schema\":{\"type\":\"array\",\"items\":{\"type\":\"string\"}}}},\"examples\":{\"E\":{\"summary\":\"s\",\"description\":\"d\",\"value\":{\"a\":2,\"b\":1},\"externalValue\":\"e\"}},\"requestBodies\":{\"RB\":{\"content\":{\"application/json\":{\"schema\":{\"type\":\"object\"}}}}},\"headers\":{\"H\":{\"schema\":{\"type\":\"string\"}}},\"securitySchemes\":{\"jwt\":{\"type\":\"http\",\"scheme\":\"bearer\",\"bearerFormat\":\"JWT\"},\"key\":{\"type\":\"apiKey\",\"in\":\"header\",\"name\":\"k\",\"description\":\"K\"},\"oauth\":{\"type\":\"oauth2\",\"flows\":{\"implicit\":{\"authorizationUrl\":\"/a\",\"scopes\":{}},\"password\":{\"tokenUrl\":\"/t\",\"refreshUrl\":\"/r\",\"scopes\":{\"a\":\"A\",\"b\":\"B\"}}},\"description\":\"o\"},\"oidc\":{\"type\":\"openIdConnect\",\"openIdConnectUrl\":\"/o\"}}},\"security\":[{\"jwt\":[]}],\"tags\":[{\"name\":\"people\",\"summary\":\"s\",\"description\":\"People\",\"parent\":\"p\",\"kind\":\"nav\",\"externalDocs\":{\"url\":\"u\",\"description\":null},\"x-t\":1}],\"externalDocs\":{\"url\":\"https://example.invalid/docs\",\"description\":null},\"jsonSchemaDialect\":\"https://example.invalid/dialect\",\"$schema\":\"https://example.invalid/schema\",\"x-root\":{\"a\":2,\"b\":1}}",
];

const fromUtoipaDefault = "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"\",\"version\":\"\"},\"paths\":{}}";
const fromUtoipaNew = "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"Test API\",\"version\":\"1.2.3\"},\"paths\":{}}";

describe("serialization", () => {
  test("default and new documents", () => {
    expect(serializeOpenApi(emptyOpenApi())).toBe(fromUtoipaDefault);
    expect(serializeOpenApi(newOpenApi("Test API", "1.2.3"))).toBe(fromUtoipaNew);
    expect(emptyOpenApi()).toEqual({ openapi: "3.1.0", info: { title: "", version: "" }, paths: {} });
  });

  test("each call gives a fresh document", () => {
    const first = newOpenApi("a", "1");
    first.paths["/x"] = {};
    expect(newOpenApi("a", "1").paths).toEqual({});
    expect(emptyOpenApi()).not.toBe(emptyOpenApi());
  });
});

describe("merge and serialization match utoipa", () => {
  for (const [index, { name, base, docs }] of cases.entries()) {
    test(name, () => {
      const target = base === null ? newOpenApi("Test API", "1.2.3") : (structuredClone(base) as OpenApi);
      for (const doc of docs) {
        mergeOpenApi(target, structuredClone(doc) as OpenApi);
      }
      expect(serializeOpenApi(target)).toBe(fromUtoipa[index] as string);
    });
  }
});

describe("merge", () => {
  test("the target keeps its own item and gains the operations it lacks", () => {
    const target = newOpenApi("t", "1");
    mergeOpenApi(target, {
      ...emptyOpenApi(),
      paths: { "/a": { get: { operationId: "first", responses: {} } } },
    });
    mergeOpenApi(target, {
      ...emptyOpenApi(),
      paths: {
        "/a": { summary: "no", get: { operationId: "second", responses: {} }, post: { operationId: "post", responses: {} } },
      },
    });
    expect(target.paths).toEqual({
      "/a": { get: { operationId: "first", responses: {} }, post: { operationId: "post", responses: {} } },
    });
  });

  test("takes copies and never changes the other document", () => {
    const other: OpenApi = {
      ...emptyOpenApi(),
      paths: { "/a": { get: { operationId: "a", responses: {} } } },
      components: { schemas: { A: { type: "string" } } },
      tags: [{ name: "t" }],
    };
    const before = structuredClone(other);
    const target = newOpenApi("t", "1");
    mergeOpenApi(target, other);
    mergeOpenApi(target, {
      ...emptyOpenApi(),
      paths: { "/a": { post: { operationId: "b", responses: {} } } },
    });
    expect(other).toEqual(before);
    const schema = target.components?.schemas?.A;
    if (schema !== undefined) {
      schema.type = "integer";
    }
    expect(other.components?.schemas?.A).toEqual({ type: "string" });
  });

  test("path extensions come over only with paths, and the other's win", () => {
    const target: OpenApi = { ...newOpenApi("t", "1"), paths: { "x-a": 1, "x-b": 1 } as never };
    mergeOpenApi(target, { ...emptyOpenApi(), paths: { "x-a": 2 } as never });
    expect(target.paths).toEqual({ "x-a": 1, "x-b": 1 } as never);
    mergeOpenApi(target, { ...emptyOpenApi(), paths: { "x-a": 2, "/p": {} } as never });
    expect(target.paths).toEqual({ "x-a": 2, "x-b": 1, "/p": {} } as never);
    expect(serializeOpenApi(target)).toBe(
      '{"openapi":"3.1.0","info":{"title":"t","version":"1"},"paths":{"/p":{},"x-a":2,"x-b":1}}',
    );
  });

  test("an empty components object leaves no empty maps behind", () => {
    const target = newOpenApi("t", "1");
    mergeOpenApi(target, { ...emptyOpenApi(), components: { schemas: {} } });
    expect(target.components).toEqual({});
  });
});

describe("normalize", () => {
  test("drops what utoipa cannot hold and orders keys", () => {
    const doc = {
      paths: { "/a": { get: { unknown: 1, operationId: "a", "x-k": { b: 1, a: 2 } } } },
      info: { version: "1", title: "t", extra: true },
      openapi: "3.1.0",
      whatever: [],
    } as unknown as OpenApi;
    const normal = normalizeOpenApi(doc);
    expect(JSON.stringify(normal)).toBe(
      '{"openapi":"3.1.0","info":{"title":"t","version":"1"},"paths":{"/a":{"get":{"operationId":"a","responses":{},"x-k":{"a":2,"b":1}}}}}',
    );
    expect(serializeOpenApi(normal)).toBe(serializeOpenApi(doc));
  });

  test("fills required fields and keeps an explicit null default", () => {
    const doc = {
      ...emptyOpenApi(),
      paths: {
        "/a": {
          parameters: [{ name: "q", in: "query" }],
          post: { requestBody: {}, externalDocs: { url: "u" }, responses: {} },
        },
      },
      components: { schemas: { V: { default: null }, E: { required: [], properties: {}, contentMediaType: "" } } },
    } as unknown as OpenApi;
    expect(serializeOpenApi(doc)).toBe(
      '{"openapi":"3.1.0","info":{"title":"","version":""},"paths":{"/a":{"parameters":[{"name":"q","in":"query","required":false}],' +
        '"post":{"externalDocs":{"url":"u","description":null},"requestBody":{"content":{}},"responses":{}}}},' +
        '"components":{"schemas":{"E":{},"V":{"default":null}}}}',
    );
  });
});

describe("values", () => {
  test("serde_json order: keys sorted by code point, recursively", () => {
    expect(serializeValue({ b: 1, a: [{ d: null, c: "x" }], "10": true, "2": false })).toBe(
      '{"10":true,"2":false,"a":[{"c":"x","d":null}],"b":1}',
    );
    expect(serializeValue("a\u0001\n\"")).toBe('"a\\u0001\\n\\""');
  });

  test("keys compare like UTF-8 bytes", () => {
    const keys = ["\u{1F600}", "\uFF61", "b", "B", "a", "ab", ""];
    expect(keys.toSorted(compareKeys)).toEqual(["", "B", "a", "ab", "b", "\uFF61", "\u{1F600}"]);
    expect(compareKeys("same", "same")).toBe(0);
  });
});

describe("types", () => {
  test("a document as utoipa writes it type-checks as OpenApi", () => {
    const written = {
      openapi: "3.1.0",
      info: { title: "t", description: "d", license: { name: "MIT", identifier: "MIT" }, version: "1" },
      paths: {
        "/api/v1/a/{id}": {
          delete: {
            tags: ["a"],
            operationId: "a.delete",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
            responses: { "204": { description: "Deleted" } },
            "x-omz-destructive": true,
          },
        },
      },
      components: { schemas: { A: { type: "object", required: ["id"], properties: { id: { type: "string" } } } } },
      tags: [{ name: "a", description: "A" }],
    };
    const doc: OpenApi = written;
    expect(normalizeOpenApi(doc)).toEqual(written);
  });
});

// Fixtures record each built-in module's `spec().openapi` fragment.
// Fixtures also record v0.2.5's merged `/api/openapi.json` with every module enabled, as utoipa wrote it.
// Pretty-printed output replaces the version with `<version>`.
// The server merges fragments in module order into `OpenApi::new(..)`.
// The first module naming a schema supplies its definition.
describe("the v0.2.5 documents", () => {
  const dir = new URL("testdata/openapi/", import.meta.url);
  const read = (name: string) => readFileSync(new URL(name, dir), "utf8");
  const index = JSON.parse(read("index.json")) as { id: string; default_enabled: boolean }[];
  const fragmentOf = (id: string) => JSON.parse(read(`${id}.json`)) as OpenApi;
  const expected = compact(read("all-static.json"));
  const title = (JSON.parse(expected) as OpenApi).info.title;
  const status = (id: string) => fragmentOf(id).components?.schemas?.Status;
  const mergeAll = (only: (module: { default_enabled: boolean }) => boolean) => {
    const merged = newOpenApi(title, "<version>");
    for (const module of index.filter(only)) {
      mergeOpenApi(merged, fragmentOf(module.id));
    }
    return serializeOpenApi(merged);
  };

  test("every module's fragment serializes to the same bytes", () => {
    expect(index.map((module) => module.id)).toEqual([
      "setup", "access", "platform", "people", "connections", "passwords", "chat", "docs", "erp",
      "sign", "meet", "tasks", "notify", "mentions", "mcp", "services", "proxmox", "ui",
    ]);
    for (const { id } of index) {
      expect(serializeOpenApi(fragmentOf(id))).toBe(compact(read(`${id}.json`)));
    }
  });

  test("merging every module gives the served document byte for byte", () => {
    expect(mergeAll(() => true)).toBe(expected);
  });

  test("merging the modules enabled by default gives that document", () => {
    const merged = mergeAll((module) => module.default_enabled);
    expect(merged.length).toBe(295_608);
    expect(createHash("sha256").update(merged).digest("hex")).toBe(
      "5b453506cd9d8857e1d4bccc3ee1c43ff5c6408933ddd9cde449fe299b206e3c",
    );
  });

  test("the first module to name a schema keeps it", () => {
    expect(status("setup")).toEqual({ type: "string", enum: ["pending", "running", "done", "failed"] });
    expect(status("passwords")).toMatchObject({ type: "object" });
    expect((JSON.parse(expected) as OpenApi).components?.schemas?.Status).toEqual(status("setup"));
  });
});

/** Drops the whitespace serde_json's pretty printer puts outside strings. */
function compact(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] as string;
    if (inString) {
      out += c;
      if (c === "\\") {
        i += 1;
        out += text[i] ?? "";
      } else if (c === '"') {
        inString = false;
      }
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c !== " " && c !== "\n" && c !== "\r" && c !== "\t") {
      out += c;
    }
  }
  return out;
}

describe("numbers", () => {
  // What utoipa 6.0.0 writes for this document read with serde_json: `Number` fields (`minimum` and the like)
  // drop a zero fraction, `Value` fields (`default`, `enum`, `example`, `examples`) keep serde's float text.
  const text = `{"openapi":"3.1.0","info":{"title":"t","version":"1"},"paths":{},"components":{"schemas":{
 "A":{"type":"number","minimum":1.0,"maximum":2.5,"multipleOf":3,"exclusiveMinimum":-0.0,"exclusiveMaximum":1e300,"default":1.0,"example":18446744073709551615,"enum":[0.5,2.0,1e21,1.5e-7,12345678901234567890,-0.0,100000000000000000000.0]},
 "B":{"type":"integer","minimum":9223372036854775808.0,"maximum":18446744073709551615,"exclusiveMinimum":-9223372036854775808,"exclusiveMaximum":1e16,"multipleOf":0.1},
 "C":{"type":"integer","minimum":-9223372036854775808.0,"maximum":4503599627370497.0,"multipleOf":1e-7,"examples":[1.0,2,{"b":1.0,"a":[3.25]}]}
}}}`;
  const fromUtoipaNumbers =
    "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"t\",\"version\":\"1\"},\"paths\":{},\"components\":{\"schemas\":{\"A\":{\"type\":\"number\",\"default\":1.0,\"enum\":[0.5,2.0,1e+21,1.5e-7,12345678901234567890,-0.0,1e+20],\"example\":18446744073709551615,\"multipleOf\":3,\"maximum\":2.5,\"minimum\":1,\"exclusiveMaximum\":1e+300,\"exclusiveMinimum\":0},\"B\":{\"type\":\"integer\",\"multipleOf\":0.1,\"maximum\":18446744073709551615,\"minimum\":9223372036854775807,\"exclusiveMaximum\":10000000000000000,\"exclusiveMinimum\":-9223372036854775808},\"C\":{\"type\":\"integer\",\"examples\":[1.0,2,{\"a\":[3.25],\"b\":1.0}],\"multipleOf\":1e-7,\"maximum\":4503599627370497,\"minimum\":-9223372036854775808}}}}";

  test("F64 and raw JSON numbers serialize as utoipa writes them", () => {
    expect(serializeOpenApi(parseJson(text) as OpenApi)).toBe(fromUtoipaNumbers);
  });

  test("schema numbers built by hand", () => {
    const doc: OpenApi = {
      ...newOpenApi("t", "1"),
      components: {
        schemas: {
          N: {
            type: "number",
            minimum: f64(1),
            maximum: f64(2.5),
            multipleOf: 3,
            exclusiveMaximum: f64(2 ** 63),
            exclusiveMinimum: JSON.rawJSON("18446744073709551615"),
            default: f64(1),
            enum: [f64(0.5), 2, JSON.rawJSON("12345678901234567890")],
          },
        },
      },
    };
    expect(serializeOpenApi(doc)).toBe(
      '{"openapi":"3.1.0","info":{"title":"t","version":"1"},"paths":{},"components":{"schemas":{"N":{"type":"number",' +
        '"default":1.0,"enum":[0.5,2,12345678901234567890],"multipleOf":3,"maximum":2.5,"minimum":1,' +
        '"exclusiveMaximum":9223372036854775807,"exclusiveMinimum":18446744073709551615}}}}',
    );
  });

  test("merge and normalize keep the leaves", () => {
    const leaf = f64(1);
    const target = newOpenApi("t", "1");
    mergeOpenApi(target, { ...emptyOpenApi(), components: { schemas: { N: { type: "number", default: leaf } } } });
    const merged = target.components?.schemas?.N?.default;
    expect(merged).toBeInstanceOf(F64);
    expect(merged).toBe(leaf);
    const normal = normalizeOpenApi(target);
    expect(normal.components?.schemas?.N?.default).toBeInstanceOf(F64);
    expect(serializeValue({ b: leaf, a: JSON.rawJSON("18446744073709551615") })).toBe('{"a":18446744073709551615,"b":1.0}');
  });

  test("as a serde_json::Value", () => {
    const value = openApiValue(parseJson(text) as OpenApi) as { components: { schemas: Record<string, Record<string, unknown>> } };
    const a = value.components.schemas.A as Record<string, unknown>;
    expect(Object.keys(a)).toEqual(Object.keys(a).toSorted());
    expect(a.default).toBeInstanceOf(F64);
    expect(a.minimum).toBe(1);
    expect(JSON.stringify(value)).toBe(serializeValue(value));
  });
});
