import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { emptyOpenApi, jsonText, mergeOpenApi, parseJson, serializeOpenApi } from "../../core/index.ts";
import { filter, parse } from "./openapi.ts";

type Json = Record<string, any>;

function serviceDoc(): Json {
  return {
    openapi: "3.0.3",
    info: { title: "Hello", version: "1" },
    paths: {
      "/api/v1/hello/greetings": {
        get: {
          operationId: "hello.greetings_list",
          summary: "List greetings",
          security: [{ bearer: [] }],
          responses: {
            "200": {
              description: "ok",
              content: { "application/json": { schema: { $ref: "#/components/schemas/Greetings" } } },
            },
          },
        },
        post: { operationId: "createGreeting", responses: { "201": { description: "made" } } },
      },
      "/api/v1/hello/greetings/{id}": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        delete: { operationId: "hello.greetings_delete", responses: { "204": { description: "gone" } } },
      },
      "/healthz": { get: { operationId: "hello.health", responses: { "200": { description: "ok" } } } },
      "/api/v1/hellothere": { get: { operationId: "hello.other", responses: { "200": { description: "ok" } } } },
    },
    components: {
      schemas: {
        Greetings: {
          type: "object",
          properties: { items: { type: "array", items: { $ref: "#/components/schemas/Greeting" } } },
        },
        Greeting: { type: "object", properties: { message: { type: "string" } } },
      },
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    },
  };
}

function parsed(doc: unknown): Json {
  const result = parse(doc);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.value as Json;
}

describe("openapi", () => {
  test("keeps_own_operations_under_the_prefix_only", () => {
    const out = filter(serviceDoc(), "hello", "Hello", "0.1.0");
    expect(out.operations).toEqual(["hello.greetings_delete", "hello.greetings_list"]);
    expect(out.dropped).toEqual(["POST /api/v1/hello/greetings", "/api/v1/hellothere", "/healthz"]);
    const paths = out.doc.paths as Json;
    expect(Object.keys(paths)).toHaveLength(2);
    const list = paths["/api/v1/hello/greetings"].get;
    expect(list.tags).toEqual(["hello"]);
    expect(list.security).toBeUndefined();
    expect(paths["/api/v1/hello/greetings/{id}"].parameters[0].name).toBe("id");
    expect(out.doc.info).toEqual({ title: "Hello", version: "0.1.0" });
  });

  test("left out paths are noted in serde_json's key order, numeric keys included", () => {
    const doc = { paths: { "10": {}, "9": {}, "/x": {}, "/api/v1/hello/a": { get: { operationId: "other" } } } };
    expect(filter(doc, "hello", "Hello", "1").dropped).toEqual(["GET /api/v1/hello/a", "/x", "10", "9"]);
  });

  test("components_and_their_references_carry_the_module_id", () => {
    const out = filter(serviceDoc(), "hello", "Hello", "0.1.0");
    const doc = out.doc as Json;
    const schemas = doc.components.schemas;
    expect(Object.keys(schemas)).toEqual(["hello.Greeting", "hello.Greetings"]);
    expect(doc.components.securitySchemes).toBeUndefined();
    expect(schemas["hello.Greetings"].properties.items.items.$ref).toBe("#/components/schemas/hello.Greeting");
    const reply = doc.paths["/api/v1/hello/greetings"].get.responses["200"];
    expect(reply.content["application/json"].schema.$ref).toBe("#/components/schemas/hello.Greetings");
  });

  test("the_kept_document_reads_as_an_openapi_value", () => {
    const out = filter(serviceDoc(), "hello", "Hello", "0.1.0");
    const back = parsed(out.doc);
    expect(back.paths["/api/v1/hello/greetings"].get.operationId).toBe("hello.greetings_list");
    expect(parse({ paths: 3 }).ok).toBe(false);
  });

  test("untyped_schemas_merge_as_any_value", () => {
    const doc = {
      openapi: "3.1.0",
      info: { title: "Hello", version: "1" },
      paths: {
        "/api/v1/hello/notes/{id}": {
          patch: {
            operationId: "hello.notes_update",
            parameters: [{ name: "id", in: "path", required: true, schema: {} }],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      meta: {},
                      tags: { type: "array", items: { description: "anything" } },
                      extra: { type: "object", additionalProperties: {} },
                      either: { anyOf: [{}, { type: "string" }] },
                    },
                  },
                  example: { schema: {} },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: {} } } } },
          },
        },
      },
      components: {
        schemas: {
          Blob: {},
          Wrapped: { type: "object", properties: { value: { $ref: "#/components/schemas/Blob" } } },
        },
      },
    };
    const out = filter(doc, "hello", "Hello", "1");
    const back = parsed(out.doc);
    const op = back.paths["/api/v1/hello/notes/{id}"].patch;
    const body = op.requestBody.content["application/json"];
    const props = body.schema.properties;
    expect(props.meta).toEqual({});
    expect(props.tags.items).toEqual({ description: "anything" });
    expect(props.extra.additionalProperties).toEqual({});
    expect(props.either.anyOf[0]).toEqual({});
    expect(body.example).toEqual({ schema: {} });
    expect(op.parameters[0].schema).toEqual({});
    expect(op.responses["200"].content["application/json"].schema).toEqual({});
    expect(back.components.schemas["hello.Blob"]).toEqual({});
    expect((out.doc as Json).components.schemas["hello.Wrapped"].properties.value).toEqual({
      $ref: "#/components/schemas/hello.Blob",
    });
  });

  test("module_operations_keep_their_effect_marks", () => {
    const doc = {
      paths: {
        "/api/v1/hello/notes/{id}/void": {
          post: {
            operationId: "hello.notes_void",
            "x-omz-destructive": true,
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const out = filter(doc, "hello", "Hello", "1");
    const back = parsed(out.doc);
    expect(back.paths["/api/v1/hello/notes/{id}/void"].post["x-omz-destructive"]).toBe(true);
  });

  test("a_document_without_paths_keeps_nothing", () => {
    const out = filter({ openapi: "3.1.0" }, "hello", "Hello", "1");
    expect(out.operations).toEqual([]);
    expect(out.doc.paths).toEqual({});
    expect(out.doc.components).toBeUndefined();
  });
});

describe("openapi parity", () => {
  // The document its fake service serves, filtered and merged.
  test("operations_and_the_ui_register_from_the_running_service", () => {
    const doc = {
      openapi: "3.0.3",
      info: { title: "svc", version: "1" },
      paths: {
        "/api/v1/hello/echo": {
          get: { operationId: "hello.echo", summary: "Echo", responses: { "200": { description: "ok" } } },
        },
        "/healthz": { get: { operationId: "health", responses: { "200": { description: "ok" } } } },
      },
    };
    const kept = filter(doc, "hello", "Svc", "1.0.0");
    expect(kept.dropped).toEqual(["/healthz"]);
    expect(kept.operations).toEqual(["hello.echo"]);
    const merged = emptyOpenApi();
    mergeOpenApi(merged, parsed(kept.doc) as never);
    expect((merged.paths as Json)["/api/v1/hello/echo"].get.operationId).toBe("hello.echo");
  });

  /**
   * Documents that do not fit are refused as serde_json and utoipa refuse them in the Rust code.
   * The refusal includes the path where our message starts.
   */
  const ERRORS: [unknown, string][] = [
    [{ paths: { "/api/v1/hello/a": { get: { operationId: "hello.a" } } } }, "paths./api/v1/hello/a.get"],
    [
      { paths: { "/api/v1/hello/a": { parameters: {}, get: { operationId: "hello.a", responses: {} } } } },
      "paths./api/v1/hello/a.parameters",
    ],
    [
      { paths: { "/api/v1/hello/a": { get: { operationId: "hello.a", responses: {}, deprecated: "yes" } } } },
      "paths./api/v1/hello/a.get.deprecated",
    ],
    [
      {
        paths: {
          "/api/v1/hello/a": { get: { operationId: "hello.a", responses: {}, servers: [{ description: "x" }] } },
        },
      },
      "paths./api/v1/hello/a.get.servers[0]",
    ],
    [
      { paths: { "/api/v1/hello/a": { get: { operationId: "hello.a", responses: { "200": { description: 3 } } } } } },
      "paths./api/v1/hello/a.get.responses.200",
    ],
    [
      { paths: { "/api/v1/hello/a": { get: { operationId: "hello.a", responses: [] } } } },
      "paths./api/v1/hello/a.get.responses",
    ],
    [
      { paths: { "/api/v1/hello/a": { get: { operationId: "hello.a", summary: 3, responses: {} } } } },
      "paths./api/v1/hello/a.get.summary",
    ],
    [
      { paths: { "/api/v1/hello/a": { get: { operationId: "hello.a", responses: {} } } }, components: { schemas: [] } },
      "components.schemas",
    ],
    [
      {
        paths: { "/api/v1/hello/a": { get: { operationId: "hello.a", responses: {} } } },
        components: { pathItems: { P: { get: {} } } },
      },
      "components.pathItems.hello.P.get",
    ],
    [
      {
        paths: { "/api/v1/hello/a": { get: { operationId: "hello.a", responses: {} } } },
        components: { schemas: { K: { type: "bogus" } } },
      },
      "components.schemas.hello.K",
    ],
  ];

  test("documents_that_do_not_fit_are_refused_as_in_rust_and_say_where", () => {
    for (const [doc, where] of ERRORS) {
      const result = parse(filter(doc, "hello", "Hello", "1").doc);
      expect(result.ok).toBe(false);
      const error = result.ok ? "" : result.error;
      expect(error.startsWith(`${where}: `)).toBe(true);
      expect(error.length).toBeGreaterThan(where.length + 2);
    }
  });

  test("a_round_trip_drops_and_fills_in_what_utoipa_does", () => {
    const doc = parseJson(RICH);
    const out = filter(doc, "hello", "Hello", "0.1.0");
    expect(serializeOpenApi(parsed(out.doc) as never)).toBe(RICH_BACK);
  });

  test("floats_keep_their_kind", () => {
    const doc = parseJson(
      '{"paths":{"/api/v1/hello/a":{"get":{"operationId":"hello.a","responses":{},"parameters":[{"name":"n","in":"query","required":false,"schema":{"type":"number","minimum":2.0,"maximum":2.5,"default":2.0}}]}}}}',
    );
    const schema = parsed(filter(doc, "hello", "Hello", "1").doc).paths["/api/v1/hello/a"].get.parameters[0].schema;
    // utoipa writes a whole `minimum` as an integer, keeps 2.5, and a `Value` default as serde_json's `2.0`.
    expect(jsonText(schema)).toBe('{"type":"number","default":2.0,"maximum":2.5,"minimum":2}');
    const float = parse(parseJson('{"openapi":"3.1.0","info":{"title":"","version":""},"paths":{},"components":{"schemas":{"A":{"type":"string","maxLength":2.0}}}}'));
    expect(float.ok).toBe(false);
  });

  test("the_example_service_document_merges_as_in_rust_and_the_golden", async () => {
    const { openapi } = await import("../../../../examples/hello-service/src/openapi.ts");
    const kept = filter(openapi, "hello", "Hello", "0.1.0");
    expect(kept.operations).toEqual(["hello.greetings_create", "hello.greetings_list"]);
    expect(kept.dropped).toEqual(["GET /api/v1/hello/ping"]);
    expect(JSON.stringify(kept.doc)).toBe(HELLO_FILTERED);
    const merged = emptyOpenApi();
    mergeOpenApi(merged, parsed(kept.doc) as never);
    expect(serializeOpenApi(merged)).toBe(HELLO_MERGED);
    // The live document of a v0.2.5 server with the example installed (tests/parity/golden/openapi.json).
    const golden = JSON.parse(
      readFileSync(new URL("../../../../tests/parity/golden/openapi.json", import.meta.url), "utf8"),
    );
    const ours = JSON.parse(serializeOpenApi(merged));
    expect(ours.paths["/api/v1/hello/greetings"]).toEqual(golden.paths["/api/v1/hello/greetings"]);
    for (const name of Object.keys(ours.components.schemas)) {
      expect(ours.components.schemas[name]).toEqual(golden.components.schemas[name]);
    }
    expect(Object.keys(golden.components.schemas).filter((name: string) => name.startsWith("hello."))).toEqual(
      Object.keys(ours.components.schemas),
    );
    expect(golden.tags).toContainEqual(ours.tags[0]);
    expect(Object.keys(golden.paths).filter((path: string) => path.startsWith("/api/v1/hello"))).toEqual(
      Object.keys(ours.paths),
    );
  });
});

/** A service document with every kind of object, and what the Rust code serves for it. */
const RICH = "{\"paths\":{\"/api/v1/hello/x\":{\"summary\":\"s\",\"servers\":[{\"url\":\"/a\",\"variables\":{\"v\":{\"default\":\"1\",\"enum\":[\"1\"]}}}],\"get\":{\"operationId\":\"hello.x\",\"externalDocs\":{\"url\":\"u\"},\"deprecated\":true,\"servers\":[{\"url\":\"/s\"}],\"parameters\":[{\"name\":\"q\",\"in\":\"query\",\"required\":false,\"style\":\"form\",\"explode\":true,\"schema\":{\"type\":[\"string\",\"null\"],\"format\":\"uuid\",\"minLength\":1,\"maximum\":2,\"minimum\":1},\"examples\":{\"a\":{}},\"allowEmptyValue\":true},{\"$ref\":\"#/components/parameters/P\",\"description\":\"d\"}],\"requestBody\":{\"$ref\":\"#/components/requestBodies/B\"},\"responses\":{\"200\":{\"description\":\"ok\",\"headers\":{\"X-A\":{\"schema\":{\"type\":\"integer\"}}},\"content\":{\"text/plain\":{\"schema\":{\"type\":\"string\"}},\"application/json\":{\"schema\":{\"oneOf\":[{\"type\":\"string\"},{\"type\":\"integer\"}],\"discriminator\":{\"propertyName\":\"k\"}}}},\"links\":{\"l\":{\"operationId\":\"o\",\"parameters\":{\"a\":1}}}},\"default\":{\"$ref\":\"#/components/responses/E\"}},\"callbacks\":{\"cb\":{\"{$request.body#/url}\":{\"post\":{\"responses\":{\"200\":{\"description\":\"ok\"}},\"security\":[{\"k\":[\"a\"]}]}}}}},\"post\":{\"operationId\":\"hello.y\",\"responses\":{\"201\":{\"description\":\"c\"}},\"x-a\":1}}},\"components\":{\"schemas\":{\"A\":{\"type\":\"string\",\"oneOf\":[{\"type\":\"string\"}]},\"B\":{\"items\":{\"type\":\"string\"}},\"C\":{\"type\":\"array\",\"items\":true},\"D\":{\"type\":\"array\",\"items\":false,\"uniqueItems\":true,\"prefixItems\":[{\"type\":\"string\"}]},\"E\":{\"allOf\":[{\"$ref\":\"#/components/schemas/A\"}],\"title\":\"t\"},\"F\":{\"anyOf\":[{\"type\":\"null\"}],\"type\":\"object\"},\"G\":{\"type\":\"object\",\"additionalProperties\":true,\"propertyNames\":{\"type\":\"string\"},\"xml\":{\"name\":\"g\"},\"enum\":[1,\"a\",null],\"default\":null,\"example\":{\"b\":1,\"a\":2}},\"H\":{\"$ref\":\"#/components/schemas/G\",\"type\":\"string\",\"readOnly\":true},\"I\":{\"type\":\"integer\",\"format\":{\"int32\":null}},\"J\":{\"type\":\"integer\",\"format\":\"custom-x\",\"multipleOf\":2}},\"responses\":{\"E\":{\"description\":\"error\"}},\"parameters\":{\"P\":{\"name\":\"p\",\"in\":\"header\",\"required\":true}},\"requestBodies\":{\"B\":{\"content\":{}}},\"pathItems\":{\"PI\":{\"get\":{\"responses\":{}}}},\"examples\":{\"X\":{\"value\":{\"z\":1}}},\"links\":{\"L\":{\"parameters\":{}}},\"headers\":{\"H\":{\"description\":\"h\"}},\"mediaTypes\":{\"M\":{\"schema\":{\"type\":\"string\"}}},\"weird\":{\"a\":1},\"x-comp\":{\"a\":1},\"securitySchemes\":{\"bearer\":{\"type\":\"http\",\"scheme\":\"bearer\"}}}}";
const RICH_BACK = "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"Hello\",\"version\":\"0.1.0\"},\"paths\":{\"/api/v1/hello/x\":{\"get\":{\"tags\":[\"hello\"],\"operationId\":\"hello.x\",\"externalDocs\":{\"url\":\"u\",\"description\":null},\"parameters\":[{\"name\":\"q\",\"in\":\"query\",\"required\":false,\"schema\":{\"type\":[\"string\",\"null\"],\"format\":\"uuid\",\"maximum\":2,\"minimum\":1,\"minLength\":1},\"style\":\"form\",\"explode\":true},{\"$ref\":\"#/components/parameters/hello.P\",\"description\":\"d\"}],\"requestBody\":{\"$ref\":\"#/components/requestBodies/hello.B\"},\"responses\":{\"200\":{\"description\":\"ok\",\"headers\":{\"X-A\":{\"schema\":{\"type\":\"integer\"}}},\"content\":{\"application/json\":{\"schema\":{\"oneOf\":[{\"type\":\"string\"},{\"type\":\"integer\"}],\"discriminator\":{\"propertyName\":\"k\"}}},\"text/plain\":{\"schema\":{\"type\":\"string\"}}},\"links\":{\"l\":{\"operationId\":\"o\",\"parameters\":{\"a\":1}}}},\"default\":{\"$ref\":\"#/components/responses/hello.E\"}},\"callbacks\":{\"cb\":{\"{$request.body#/url}\":{\"post\":{\"responses\":{\"200\":{\"description\":\"ok\"}},\"security\":[{\"k\":[\"a\"]}]}}}},\"deprecated\":true,\"servers\":[{\"url\":\"/s\"}]},\"post\":{\"tags\":[\"hello\"],\"operationId\":\"hello.y\",\"responses\":{\"201\":{\"description\":\"c\"}},\"x-a\":1}}},\"components\":{\"schemas\":{\"hello.A\":{\"type\":\"string\"},\"hello.B\":{\"type\":null,\"items\":{\"type\":\"string\"}},\"hello.C\":{\"type\":\"array\"},\"hello.D\":{\"type\":\"array\",\"items\":false,\"prefixItems\":[{\"type\":\"string\"}],\"uniqueItems\":true},\"hello.E\":{\"allOf\":[{\"$ref\":\"#/components/schemas/hello.A\"}],\"title\":\"t\"},\"hello.F\":{\"type\":\"object\"},\"hello.G\":{\"type\":\"object\",\"enum\":[1,\"a\",null],\"additionalProperties\":true,\"propertyNames\":{\"type\":\"string\"},\"example\":{\"a\":2,\"b\":1},\"xml\":{\"name\":\"g\"}},\"hello.H\":{\"$ref\":\"#/components/schemas/hello.G\",\"readOnly\":true},\"hello.I\":{\"type\":\"integer\",\"format\":\"int32\"},\"hello.J\":{\"type\":\"integer\",\"format\":\"custom-x\",\"multipleOf\":2}},\"responses\":{\"hello.E\":{\"description\":\"error\"}},\"parameters\":{\"hello.P\":{\"name\":\"p\",\"in\":\"header\",\"required\":true}},\"examples\":{\"hello.X\":{\"value\":{\"z\":1}}},\"requestBodies\":{\"hello.B\":{\"content\":{}}},\"headers\":{\"hello.H\":{\"description\":\"h\"}},\"links\":{\"hello.L\":{}},\"pathItems\":{\"hello.PI\":{\"get\":{\"responses\":{}}}},\"mediaTypes\":{\"hello.M\":{\"schema\":{\"type\":\"string\"}}},\"x-comp\":{\"hello.a\":1}},\"tags\":[{\"name\":\"hello\",\"description\":\"Hello\"}]}";
/** The example service's document after `filter`, and merged into `OpenApi::default()`, from the Rust code. */
const HELLO_FILTERED = "{\"components\":{\"schemas\":{\"hello.Caller\":{\"description\":\"The caller as the X-Omz-Actor token named them\",\"properties\":{\"email\":{\"type\":\"string\"},\"id\":{\"type\":\"string\"},\"name\":{\"type\":\"string\"},\"permissions\":{\"items\":{\"type\":\"string\"},\"type\":\"array\"},\"type\":{\"type\":\"string\"}},\"type\":\"object\"},\"hello.Greeting\":{\"properties\":{\"created_at\":{\"format\":\"date-time\",\"type\":\"string\"},\"from_id\":{\"type\":\"string\"},\"from_name\":{\"type\":\"string\"},\"id\":{\"type\":\"string\"},\"message\":{\"type\":\"string\"},\"to_id\":{\"type\":\"string\"},\"to_name\":{\"type\":\"string\"}},\"type\":\"object\"},\"hello.GreetingList\":{\"properties\":{\"caller\":{\"$ref\":\"#/components/schemas/hello.Caller\"},\"items\":{\"items\":{\"$ref\":\"#/components/schemas/hello.Greeting\"},\"type\":\"array\"},\"next_cursor\":{\"type\":[\"string\",\"null\"]}},\"type\":\"object\"},\"hello.NewGreeting\":{\"properties\":{\"message\":{\"maxLength\":500,\"minLength\":1,\"type\":\"string\"},\"to\":{\"description\":\"The person's id\",\"type\":\"string\"}},\"required\":[\"to\",\"message\"],\"type\":\"object\"}}},\"info\":{\"title\":\"Hello\",\"version\":\"0.1.0\"},\"openapi\":\"3.1.0\",\"paths\":{\"/api/v1/hello/greetings\":{\"get\":{\"operationId\":\"hello.greetings_list\",\"parameters\":[{\"in\":\"query\",\"name\":\"limit\",\"required\":false,\"schema\":{\"maximum\":200,\"minimum\":1,\"type\":\"integer\"}}],\"responses\":{\"200\":{\"content\":{\"application/json\":{\"schema\":{\"$ref\":\"#/components/schemas/hello.GreetingList\"}}},\"description\":\"Greetings\"}},\"summary\":\"List greetings you sent or received (admins see all), and who the service sees calling\",\"tags\":[\"hello\"]},\"post\":{\"operationId\":\"hello.greetings_create\",\"requestBody\":{\"content\":{\"application/json\":{\"schema\":{\"$ref\":\"#/components/schemas/hello.NewGreeting\"}}},\"required\":true},\"responses\":{\"201\":{\"content\":{\"application/json\":{\"schema\":{\"$ref\":\"#/components/schemas/hello.Greeting\"}}},\"description\":\"Sent\"}},\"summary\":\"Greet someone; they get a notification (needs hello:greet)\",\"tags\":[\"hello\"]}}},\"tags\":[{\"description\":\"Hello\",\"name\":\"hello\"}]}";
const HELLO_MERGED = "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"\",\"version\":\"\"},\"paths\":{\"/api/v1/hello/greetings\":{\"get\":{\"tags\":[\"hello\"],\"summary\":\"List greetings you sent or received (admins see all), and who the service sees calling\",\"operationId\":\"hello.greetings_list\",\"parameters\":[{\"name\":\"limit\",\"in\":\"query\",\"required\":false,\"schema\":{\"type\":\"integer\",\"maximum\":200,\"minimum\":1}}],\"responses\":{\"200\":{\"description\":\"Greetings\",\"content\":{\"application/json\":{\"schema\":{\"$ref\":\"#/components/schemas/hello.GreetingList\"}}}}}},\"post\":{\"tags\":[\"hello\"],\"summary\":\"Greet someone; they get a notification (needs hello:greet)\",\"operationId\":\"hello.greetings_create\",\"requestBody\":{\"content\":{\"application/json\":{\"schema\":{\"$ref\":\"#/components/schemas/hello.NewGreeting\"}}},\"required\":true},\"responses\":{\"201\":{\"description\":\"Sent\",\"content\":{\"application/json\":{\"schema\":{\"$ref\":\"#/components/schemas/hello.Greeting\"}}}}}}}},\"components\":{\"schemas\":{\"hello.Caller\":{\"type\":\"object\",\"description\":\"The caller as the X-Omz-Actor token named them\",\"properties\":{\"email\":{\"type\":\"string\"},\"id\":{\"type\":\"string\"},\"name\":{\"type\":\"string\"},\"permissions\":{\"type\":\"array\",\"items\":{\"type\":\"string\"}},\"type\":{\"type\":\"string\"}}},\"hello.Greeting\":{\"type\":\"object\",\"properties\":{\"created_at\":{\"type\":\"string\",\"format\":\"date-time\"},\"from_id\":{\"type\":\"string\"},\"from_name\":{\"type\":\"string\"},\"id\":{\"type\":\"string\"},\"message\":{\"type\":\"string\"},\"to_id\":{\"type\":\"string\"},\"to_name\":{\"type\":\"string\"}}},\"hello.GreetingList\":{\"type\":\"object\",\"properties\":{\"caller\":{\"$ref\":\"#/components/schemas/hello.Caller\"},\"items\":{\"type\":\"array\",\"items\":{\"$ref\":\"#/components/schemas/hello.Greeting\"}},\"next_cursor\":{\"type\":[\"string\",\"null\"]}}},\"hello.NewGreeting\":{\"type\":\"object\",\"required\":[\"to\",\"message\"],\"properties\":{\"message\":{\"type\":\"string\",\"maxLength\":500,\"minLength\":1},\"to\":{\"type\":\"string\",\"description\":\"The person's id\"}}}}},\"tags\":[{\"name\":\"hello\",\"description\":\"Hello\"}]}";
