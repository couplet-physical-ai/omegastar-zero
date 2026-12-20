import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

import { mergeOpenApi, newOpenApi, type OpenApi, serializeOpenApi } from "./openapi.ts";
import type { ModuleSpec } from "./module.ts";
import {
  compactJson,
  expectOpenApiMatchesGolden,
  fragmentBytes,
  GOLDEN_FRAGMENTS,
  goldenFragment,
  MODULES_ADDED_SINCE_V025,
  releaseSpecs,
  withoutAdditions,
} from "./openapi-testing.ts";
import { adaptGenerated, MODULE_LICENSE, moduleOpenApi, named, OpenApiRegistry } from "./openapi-zod.ts";
import {
  bool,
  datetime,
  datetimeDb,
  deserializeJson,
  deserializeValue,
  f32,
  f64Num,
  i16,
  i32,
  i64,
  i64Exact,
  i8,
  isize,
  isizeExact,
  naiveDate,
  serde,
  string,
  u16,
  u32,
  u64,
  u64Exact,
  u8,
  usize,
  usizeExact,
  uuid,
  value,
} from "./serde/index.ts";
import { VERSION } from "./version.ts";
import * as mentions from "./testdata/openapi-zod/mentions.ts";
import * as people from "./testdata/openapi-zod/people.ts";

describe("module fragments generated from zod", () => {
  test("mentions, declared from its model.ts schemas, is its v0.2.5 fragment byte for byte", () => {
    expectOpenApiMatchesGolden(mentions.openapi(), goldenFragment("mentions"));
  });

  test("people, converted by codegen.ts, is its v0.2.5 fragment byte for byte", () => {
    expectOpenApiMatchesGolden(people.openapi(), goldenFragment("people"));
  });

  test("a spec whose openapi() generates is checked by its id", () => {
    expectOpenApiMatchesGolden({
      id: "mentions",
      name: "Mentions",
      defaultEnabled: true,
      migrations: null,
      routes: () => {
        throw new Error("unused");
      },
      openapi: mentions.openapi,
    } as unknown as Parameters<typeof expectOpenApiMatchesGolden>[0]);
  });

  test("the generated fragments merge into the served document as the static ones did", () => {
    const merged = newOpenApi("Omegastar Zero", "<version>");
    const staticMerged = newOpenApi("Omegastar Zero", "<version>");
    for (const [id, doc] of [["people", people.openapi()], ["mentions", mentions.openapi()]] as const) {
      mergeOpenApi(merged, doc);
      mergeOpenApi(staticMerged, JSON.parse(goldenFragment(id) ?? "") as OpenApi);
    }
    expect(serializeOpenApi(merged)).toBe(serializeOpenApi(staticMerged));
  });

  test("the document carries the server's version, the module license and no tags unless given", () => {
    const registry = new OpenApiRegistry();
    const doc = moduleOpenApi(registry, { title: "omz-x" });
    expect(doc.info).toEqual({ title: "omz-x", license: MODULE_LICENSE, version: VERSION });
    expect(serializeOpenApi(doc)).toBe(
      `{"openapi":"3.1.0","info":{"title":"omz-x","license":{"name":"Apache-2.0","identifier":"Apache-2.0"},"version":"${VERSION}"},"paths":{}}`,
    );
    const bare = moduleOpenApi(registry, { title: "t", description: "d", license: null, version: "9", tags: [] });
    expect(serializeOpenApi(bare)).toBe(
      `{"openapi":"3.1.0","info":{"title":"t","description":"d","version":"9"},"paths":{},"tags":[]}`,
    );
  });

  test("each call returns a document of its own, generated again when the registry grows", () => {
    const first = mentions.openapi();
    first.paths = {};
    expect(Object.keys(mentions.openapi().paths)).toEqual(["/api/v1/mentions/notify", "/api/v1/mentions/search"]);
    const registry = new OpenApiRegistry();
    expect(moduleOpenApi(registry, { title: "t" }).components).toBeUndefined();
    registry.register("A", z.string());
    expect(moduleOpenApi(registry, { title: "t" }).components).toEqual({ schemas: { A: { type: "string" } } });
    expect(moduleOpenApi(registry, { title: "u" }).info.title).toBe("u");
  });
});

describe("the adapter", () => {
  test("drops empty webhooks, empty component maps and empty response descriptions", () => {
    const doc = adaptGenerated({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: { "/a": { get: { responses: { "200": { description: "" }, "404": { description: "gone" } } } } },
      webhooks: {},
      components: { schemas: {}, parameters: {} },
    });
    expect(doc).toEqual({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: { "/a": { get: { responses: { "200": {}, "404": { description: "gone" } } } } },
    });
    const kept = adaptGenerated({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: {},
      components: { schemas: { A: { type: "string" } }, parameters: {} },
    });
    expect(kept.components).toEqual({ schemas: { A: { type: "string" } } });
  });

  test("puts a $ref's siblings back next to it", () => {
    const ref = { $ref: "#/components/schemas/A" };
    const doc = adaptGenerated({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: {},
      components: {
        schemas: {
          B: {
            type: "object",
            properties: {
              a: { allOf: [ref, { description: "the a" }] },
              typed: { allOf: [ref, { type: "object" }] },
              two: { allOf: [ref, { $ref: "#/components/schemas/C" }] },
              more: { allOf: [ref, { description: "x" }], description: "y" },
              nested: { oneOf: [{ allOf: [ref, { description: "n", serde: { type: "u8" } }] }, { type: "null" }] },
            },
          },
        },
      },
    });
    expect(doc.components?.schemas?.B?.properties).toEqual({
      a: { $ref: "#/components/schemas/A", description: "the a" },
      typed: { allOf: [ref, { type: "object" }] },
      two: { allOf: [ref, { $ref: "#/components/schemas/C" }] },
      more: { allOf: [ref, { description: "x" }], description: "y" },
      nested: { oneOf: [{ $ref: "#/components/schemas/A", description: "n" }, { type: "null" }] },
    });
  });

  test("parameter schemas are not nullable, have no default and leave the description to the parameter", () => {
    const doc = adaptGenerated({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: {
        "/a/{id}": {
          parameters: [{ name: "id", in: "path", required: true, schema: { type: ["string", "null"] } }],
          get: {
            parameters: [
              { name: "q", in: "query", description: "Q", schema: { type: "string", default: "", description: "Q" } },
              { name: "s", in: "query", description: "S", schema: { type: "string", description: "other" } },
              { name: "n", in: "query", schema: { type: ["integer", "string", "null"] } },
              { name: "r", in: "query", description: "R", schema: { $ref: "#/components/schemas/R", description: "R" } },
            ],
            responses: {},
          },
        },
      },
    });
    const item = doc.paths["/a/{id}"];
    expect(item?.parameters?.[0]?.schema).toEqual({ type: "string" });
    expect(item?.get?.parameters?.map((parameter) => parameter.schema)).toEqual([
      { type: "string" },
      { type: "string", description: "other" },
      { type: ["integer", "string"] },
      { $ref: "#/components/schemas/R" },
    ]);
  });

  test("core's serde builders give utoipa's types and formats", () => {
    const registry = new OpenApiRegistry();
    registry.register(
      "All",
      serde(
        z.strictObject({
          a: u16(),
          b: u64().nullish(),
          c: usize(),
          d: i64(),
          e: f64Num().nullish(),
          f: uuid(),
          g: datetime().nullish(),
          h: naiveDate(),
          i: u16().min(1).openapi({ minimum: 1 }),
          j: uuid().openapi({ format: "custom" }),
          k: value().nonoptional(),
          l: value(),
          m: string(),
          n: z.int().openapi({ format: "int32" }),
        }),
        { name: "All" },
      ),
    );
    const schema = moduleOpenApi(registry, { title: "t" }).components?.schemas?.All;
    expect(schema).toEqual({
      type: "object",
      required: ["a", "c", "d", "f", "h", "i", "j", "k", "m", "n"],
      properties: {
        a: { type: "integer", format: "int32", minimum: 0 },
        b: { type: ["integer", "null"], format: "int64", minimum: 0 },
        c: { type: "integer", minimum: 0 },
        d: { type: "integer", format: "int64" },
        e: { type: ["number", "null"], format: "double" },
        f: { type: "string", format: "uuid" },
        g: { type: ["string", "null"], format: "date-time" },
        h: { type: "string", format: "date" },
        i: { type: "integer", format: "int32", minimum: 1 },
        j: { type: "string", format: "custom" },
        k: {},
        l: {},
        m: { type: "string" },
        n: { type: "integer", format: "int32" },
      },
      additionalProperties: false,
    });
    expect(serializeOpenApi(moduleOpenApi(registry, { title: "t" }))).not.toContain("serde");
  });

  test("every builder keeps its type through .openapi, .describe, .nullable, .optional and .default", () => {
    const registry = new OpenApiRegistry();
    const shape: Record<string, z.ZodType> = {};
    const expected: Record<string, Record<string, unknown>> = {};
    const required: string[] = [];
    for (const [name, builder, schema, fallback] of BUILDERS) {
      const nullable = { ...schema, type: [schema.type, "null"] };
      const cases: [string, z.ZodType, Record<string, unknown>, boolean][] = [
        ["bare", builder(), schema, true],
        ["openapi", builder().openapi({ description: "d" }), { ...schema, description: "d" }, true],
        ["describe", builder().describe("d"), { ...schema, description: "d" }, true],
        ["nullable", builder().nullable(), nullable, true],
        ["optional", builder().optional(), schema, false],
        ["default", builder().default(fallback as never), { ...schema, default: writtenDefault(fallback) }, false],
        ["openapiNullable", builder().openapi({ description: "d" }).nullable(), { ...nullable, description: "d" }, true],
        ["describeOptional", builder().describe("d").optional(), { ...schema, description: "d" }, false],
        ["openapiDescribe", builder().openapi({ example: fallback }).describe("d"), { ...schema, description: "d", example: writtenDefault(fallback) }, true],
      ];
      for (const [modifier, field, want, isRequired] of cases) {
        const key = `${name}_${modifier}`;
        shape[key] = field;
        expected[key] = want;
        if (isRequired) {
          required.push(key);
        }
      }
    }
    registry.register("All", z.object(shape));
    const schema = moduleOpenApi(registry, { title: "t" }).components?.schemas?.All;
    expect(schema?.properties).toEqual(expected);
    expect(schema?.required).toEqual(required);
  });

  test("the exact builders are documented exactly as their number twins", () => {
    const registry = new OpenApiRegistry();
    registry.register(
      "Exact",
      z.object({
        a: i64Exact(),
        b: u64Exact(),
        c: usizeExact(),
        d: isizeExact(),
        e: i64Exact().openapi({ description: "E" }),
        f: u64Exact().describe("F"),
        g: u64Exact().nullable(),
        h: usizeExact().optional(),
        i: i64Exact().default(-5n),
        j: i64Exact().default(9007199254740993n),
        k: u64Exact().nullish().describe("K"),
      }),
    );
    registry.register(
      "Twins",
      z.object({
        a: i64(),
        b: u64(),
        c: usize(),
        d: isize(),
        e: i64().openapi({ description: "E" }),
        f: u64().describe("F"),
        g: u64().nullable(),
        h: usize().optional(),
        i: i64().default(-5),
        k: u64().nullish().describe("K"),
      }),
    );
    const schemas = moduleOpenApi(registry, { title: "t" }).components?.schemas ?? {};
    const { j, ...exact } = (schemas.Exact?.properties ?? {}) as Record<string, unknown>;
    expect(exact).toEqual((schemas.Twins?.properties ?? {}) as Record<string, unknown>);
    expect(schemas.Exact?.required).toEqual(schemas.Twins?.required);
    expect(exact.a).toEqual({ type: "integer", format: "int64" });
    expect(exact.b).toEqual({ type: "integer", format: "int64", minimum: 0 });
    expect(exact.c).toEqual({ type: "integer", minimum: 0 });
    expect(exact.d).toEqual({ type: "integer" });
    expect(exact.i).toEqual({ type: "integer", format: "int64", default: -5 });
    // A bigint default is a JSON integer, also past 2^53.
    expect(serializeOpenApi({ openapi: "3.1.0", info: { title: "t", version: "1" }, paths: {}, components: { schemas: { J: (j ?? {}) as Record<string, unknown> } } })).toBe(
      '{"openapi":"3.1.0","info":{"title":"t","version":"1"},"paths":{},"components":{"schemas":{"J":{"type":"integer","format":"int64","default":9007199254740993}}}}',
    );
    expect(serializeOpenApi(moduleOpenApi(registry, { title: "t" }))).not.toContain("pattern");
  });

  test("an Option<Ref> query parameter is a plain $ref", () => {
    const registry = new OpenApiRegistry();
    const filter = registry.register("Filter", z.enum(["open", "closed"]));
    const inner = registry.register("Inner", z.object({ x: z.string() }));
    registry.registerPath({
      method: "get",
      path: "/a",
      request: {
        query: z.object({
          status: filter.openapi({ param: { description: "Only these." } }).nullish(),
          plain: filter.nullish(),
          object: inner.nullable().optional(),
          some: filter.optional(),
          described: filter.describe("Described.").optional(),
          maybe: filter.describe("Maybe.").nullish(),
        }),
      },
      responses: { "200": { description: "ok" } },
    });
    const parameters = moduleOpenApi(registry, { title: "t" }).paths["/a"]?.get?.parameters;
    expect(parameters).toEqual([
      { name: "status", in: "query", description: "Only these.", required: false, schema: { $ref: "#/components/schemas/Filter" } },
      { name: "plain", in: "query", required: false, schema: { $ref: "#/components/schemas/Filter" } },
      { name: "object", in: "query", required: false, schema: { $ref: "#/components/schemas/Inner" } },
      { name: "some", in: "query", required: false, schema: { $ref: "#/components/schemas/Filter" } },
      { name: "described", in: "query", description: "Described.", required: false, schema: { $ref: "#/components/schemas/Filter" } },
      { name: "maybe", in: "query", description: "Maybe.", required: false, schema: { $ref: "#/components/schemas/Filter" } },
    ]);
    const doc = adaptGenerated({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: {
        "/b": {
          get: {
            parameters: [
              { name: "r", in: "query", schema: { allOf: [{ $ref: "#/R" }, { type: ["string", "null"], description: "x" }] } },
              { name: "s", in: "query", schema: { allOf: [{ $ref: "#/R" }, { type: "string" }] } },
              { name: "e", in: "query", schema: { type: "string", enum: ["a", null] } },
            ],
            responses: {},
          },
        },
      },
    });
    expect(doc.paths["/b"]?.get?.parameters?.map((parameter) => parameter.schema)).toEqual([
      { $ref: "#/R", description: "x" },
      { allOf: [{ $ref: "#/R" }, { type: "string" }] },
      { type: "string", enum: ["a"] },
    ]);
  });
});

/** Each builder core documents, the schema utoipa wrote for its Rust type, and a default of its kind. */
const BUILDERS: [string, () => z.ZodType, Record<string, unknown>, unknown][] = [
  ["u8", u8, { type: "integer", format: "int32", minimum: 0 }, 3],
  ["u16", u16, { type: "integer", format: "int32", minimum: 0 }, 3],
  ["u32", u32, { type: "integer", format: "int32", minimum: 0 }, 3],
  ["u64", u64, { type: "integer", format: "int64", minimum: 0 }, 3],
  ["usize", usize, { type: "integer", minimum: 0 }, 3],
  ["i8", i8, { type: "integer", format: "int32" }, -3],
  ["i16", i16, { type: "integer", format: "int32" }, -3],
  ["i32", i32, { type: "integer", format: "int32" }, -3],
  ["i64", i64, { type: "integer", format: "int64" }, -3],
  ["isize", isize, { type: "integer" }, -3],
  ["i64Exact", i64Exact, { type: "integer", format: "int64" }, -3n],
  ["u64Exact", u64Exact, { type: "integer", format: "int64", minimum: 0 }, 3n],
  ["usizeExact", usizeExact, { type: "integer", minimum: 0 }, 3n],
  ["isizeExact", isizeExact, { type: "integer" }, -3n],
  ["f32", f32, { type: "number", format: "float" }, 1.5],
  ["f64Num", f64Num, { type: "number", format: "double" }, 1.5],
  ["uuid", uuid, { type: "string", format: "uuid" }, "0190c0de-0000-7000-8000-000000000000"],
  ["datetime", datetime, { type: "string", format: "date-time" }, "2026-01-02T03:04:05Z"],
  ["datetimeDb", datetimeDb, { type: "string", format: "date-time" }, "2026-01-02T03:04:05Z"],
  ["naiveDate", naiveDate, { type: "string", format: "date" }, "2026-01-02"],
];

/** A default as the document holds it: a bigint as a number. */
function writtenDefault(fallback: unknown): unknown {
  return typeof fallback === "bigint" ? Number(fallback) : fallback;
}

/** A schema's `properties`, by name. */
function propertiesOf(schema: { properties?: unknown } | undefined): Record<string, unknown> {
  return (schema?.properties ?? {}) as Record<string, unknown>;
}

function serdeOf(schema: z.ZodType): unknown {
  return (schema.meta() as { serde?: unknown } | undefined)?.serde;
}

describe("the generator's build", () => {
  test("is the ES module, which shares the one zod core imports", () => {
    expect(Bun.resolveSync("@asteasolutions/zod-to-openapi", import.meta.dir)).toEndWith("/dist/index.mjs");
    const commonJs = Object.keys(require.cache).filter((path) => /\/(zod|zod-to-openapi)\/.*\.cjs$/.test(path));
    expect(commonJs).toEqual([]);
  });
});

describe("serde metadata through .openapi()", () => {
  test("every builder's clone keeps its serde meta, also through .describe and .meta after it", () => {
    for (const [name, builder] of BUILDERS) {
      const own = serdeOf(builder());
      expect({ name, serde: own }).not.toEqual({ name, serde: undefined });
      const documented = builder().openapi({ description: "d" });
      expect({ name, serde: serdeOf(documented) }).toEqual({ name, serde: own });
      expect({ name, serde: serdeOf(documented.describe("e")) }).toEqual({ name, serde: own });
      expect({ name, serde: serdeOf(documented.meta({ title: "t" })) }).toEqual({ name, serde: own });
      expect({ name, serde: serdeOf(builder().describe("e").openapi({ example: 1 })) }).toEqual({ name, serde: own });
    }
    const struct = serde(z.object({ a: u16() }), { name: "Named", containerDefault: true });
    expect(serdeOf(struct.openapi({ description: "d" }))).toEqual({ name: "Named", containerDefault: true });
    expect(serdeOf(struct.openapi("Named", { description: "d" }))).toEqual({ name: "Named", containerDefault: true });
    expect(serdeOf(z.string().openapi({ description: "d" }))).toBeUndefined();
  });

  test("a described request schema reads as the undescribed one", () => {
    const Input = serde(
      z.strictObject({
        to: string().openapi({ description: "Who." }),
        data: serde(value(), { default: true }).openapi({ description: "Free-form data." }),
        count: u16().default(7).openapi({ description: "How many." }),
        until: serde(datetime().nullish(), { doubleOption: true }).openapi({ description: "Until when." }),
        id: uuid().openapi({ description: "The id." }),
        big: u64Exact().openapi({ description: "Exact." }),
        since: serde(datetime().nullish(), { doubleOption: true }).meta({ description: "Since when." }),
        upto: serde(datetime().nullish(), { doubleOption: true }).openapi({ example: null }).meta({ title: "Upto" }),
      }),
      { name: "Input" },
    ).openapi({ description: "The input." });
    const id = "0190C0DE-0000-7000-8000-00000000000A";
    const missing = { to: "x", id, big: 18446744073709551615n };
    const read = deserializeValue(missing, Input) as Record<string, unknown>;
    expect(read.data).toBeNull();
    expect(read.count).toBe(7);
    expect("until" in read ? read.until : undefined).toBeUndefined();
    expect(read.id).toBe(id.toLowerCase());
    expect(read.big).toBe(18446744073709551615n);
    const nulled = deserializeJson(
      new TextEncoder().encode(`{"to":"x","until":null,"upto":null,"id":"${id}","big":5}`),
      Input,
    ) as Record<string, unknown>;
    expect(nulled.until).toBeNull();
    expect("since" in nulled ? nulled.since : undefined).toBeUndefined();
    expect(nulled.data).toBeNull();
    expect(nulled.upto).toBeNull();
    expect("upto" in read ? read.upto : undefined).toBeUndefined();
    expect(nulled.big).toBe(5n);
    const given = deserializeJson(
      new TextEncoder().encode(`{"to":"x","until":"2026-01-02T03:04:05Z","id":"${id}","big":5}`),
      Input,
    ) as Record<string, unknown>;
    expect(given.until).toBe("2026-01-02T03:04:05Z");
    expect(() => deserializeJson(new TextEncoder().encode(`{"to":"x","id":"${id}","big":-1}`), Input)).toThrow();
    expect(() => deserializeJson(new TextEncoder().encode(`{"to":"x","id":"${id}","big":5,"extra":1}`), Input)).toThrow();
  });
});

// The composed server (`server/modules.ts`), once every module it lists is present: each module's
// `spec().openapi()`, static or generated, is its v0.2.5 fragment, and together they merge into the served document.
const composed = readFileSync(new URL("../server/modules.ts", import.meta.url), "utf8");
const moduleDirs = [...composed.matchAll(/"\.\.\/modules\/([a-z_-]+)\/index\.ts"/g)].map((match) => match[1] ?? "");
const complete =
  moduleDirs.length > 0 && moduleDirs.every((dir) => existsSync(new URL(`../modules/${dir}/index.ts`, import.meta.url)));

describe("the built-in modules' fragments", () => {
  test("every module serves its golden fragment and they merge into the served document", async () => {
    if (!complete) return;
    const { all } = (await import("../server/modules.ts")) as { all: () => ModuleSpec[] };
    // Modules new since v0.2.5 have no golden; their whole document is a named addition, checked in their own tests.
    // A module added in a checkout is not part of the release and is left out.
    const specs = releaseSpecs(all()).filter((spec) => !MODULES_ADDED_SINCE_V025.includes(spec.id));
    const index = JSON.parse(readFileSync(new URL("index.json", GOLDEN_FRAGMENTS), "utf8")) as { id: string }[];
    expect(specs.map((spec) => spec.id)).toEqual(index.map((module) => module.id));
    const merged = newOpenApi("Omegastar Zero", "<version>");
    for (const spec of specs) {
      expectOpenApiMatchesGolden(spec);
      mergeOpenApi(merged, withoutAdditions(spec.openapi(), spec.id));
    }
    expect(serializeOpenApi(merged)).toBe(compactJson(readFileSync(new URL("all-static.json", GOLDEN_FRAGMENTS), "utf8")));
  });

  test("fragmentBytes writes the server's version as the goldens do", () => {
    const doc = newOpenApi("t", VERSION);
    expect(fragmentBytes(doc)).toBe('{"openapi":"3.1.0","info":{"title":"t","version":"<version>"},"paths":{}}');
    expect(fragmentBytes(newOpenApi("", ""))).toBe('{"openapi":"3.1.0","info":{"title":"","version":""},"paths":{}}');
    expect(compactJson('{ "a" : [1, "b c\\" d"]\n}')).toBe('{"a":[1,"b c\\" d"]}');
  });
});

describe("utoipa's shapes the generator writes otherwise", () => {
  test("int64 fields declared with the exact builders are their v0.2.5 schemas byte for byte", () => {
    const registry = new OpenApiRegistry();
    registry.register("ChatInfo", z.object({ zulip_user_id: i64Exact(), realm_name: string(), email: string() }));
    registry.register(
      "ArchivedChannel",
      z.object({
        stream_id: i64Exact(),
        name: string(),
        description: serde(string(), { default: true }),
        invite_only: serde(bool(), { default: true }),
      }),
    );
    registry.register(
      "Backup",
      z
        .object({
          id: string().describe("Module id."),
          file: string().describe("The file name under `<data_dir>/backups/<id>/`, which `services.restore` takes."),
          bytes: u64Exact(),
          created_at: datetime(),
        })
        .describe("A backup file of a module."),
    );
    registry.register(
      "Pool",
      z
        .object({
          node: string(),
          name: string(),
          health: string().nullish().describe("`ONLINE`, `DEGRADED`, `FAULTED`, `OFFLINE`, `UNAVAIL` or `REMOVED`."),
          size: u64Exact().nullish(),
          alloc: u64Exact().nullish(),
          free: u64Exact().nullish(),
          frag: u64Exact().openapi({ description: "Fragmentation in percent." }).nullish(),
        })
        .describe("A ZFS pool."),
    );
    registry.register(
      "ContentOut",
      z.object({
        changed_blocks: usizeExact(),
        stored: bool().describe("false: applied and live but not stored yet (202); it is stored shortly, do not resend"),
        content_rev: i64Exact()
          .nullish()
          .describe(
            "null while the write is not stored yet (202), or when its derive did not finish in time (it still lands)",
          ),
        version: i32().nullish().describe("The snapshot taken before the write, if any"),
      }),
    );
    registry.register(
      "ShareBody",
      z
        .strictObject({ expires_in_days: i64Exact().openapi({ description: "1 to 90; 7 when left out." }).nullish() })
        .describe("`{expires_in_days?}`."),
    );
    const doc = moduleOpenApi(registry, { title: "t", version: "1" });
    const golden = newOpenApi("t", "1");
    golden.info.license = MODULE_LICENSE;
    const schemas: Record<string, unknown> = {};
    for (const [id, name] of [
      ["services", "Backup"],
      ["chat", "ArchivedChannel"],
      ["chat", "ChatInfo"],
      ["docs", "ContentOut"],
      ["proxmox", "Pool"],
      ["sign", "ShareBody"],
    ] as const) {
      schemas[name] = (JSON.parse(goldenFragment(id) ?? "{}") as OpenApi).components?.schemas?.[name];
    }
    golden.components = { schemas } as OpenApi["components"];
    expect(serializeOpenApi(doc)).toBe(serializeOpenApi(golden));
  });

  test("a builder under a wrapper with serde meta of its own keeps its type", () => {
    const registry = new OpenApiRegistry();
    registry.register(
      "W",
      z.object({
        a: serde(u16().optional(), { default: true }),
        b: serde(datetime().nullish(), { doubleOption: true }),
        c: serde(datetime().nullish(), { doubleOption: true }).describe("C"),
        d: serde(u64Exact().nullish(), { default: true }).openapi({ description: "D" }),
        e: serde(u32().nullish(), { default: true }).meta({ description: "E" }),
        f: serde(i64().default(3), { default: true }),
        g: serde(u16(), { type: "u64" }).optional(),
      }),
    );
    expect(moduleOpenApi(registry, { title: "t" }).components?.schemas?.W?.properties).toEqual({
      a: { type: "integer", format: "int32", minimum: 0 },
      b: { type: ["string", "null"], format: "date-time" },
      c: { type: ["string", "null"], format: "date-time", description: "C" },
      d: { type: ["integer", "null"], format: "int64", minimum: 0, description: "D" },
      e: { type: ["integer", "null"], format: "int32", minimum: 0, description: "E" },
      f: { type: "integer", format: "int64", default: 3 },
      g: { type: "integer", format: "int64", minimum: 0 },
    });
    expect(serializeOpenApi(moduleOpenApi(registry, { title: "t" }))).not.toContain("serdeType");
  });

  test("Option<Ref> in a body is oneOf with null, the description on the $ref", () => {
    const registry = new OpenApiRegistry();
    const kind = registry.register("Kind", z.enum(["a", "b"]));
    const inner = registry.register("Inner", serde(z.object({ x: string() }), { name: "Inner" }));
    registry.register(
      "O",
      z.object({ a: kind.nullish(), b: kind.nullable(), c: kind.describe("C").nullish(), d: inner.nullish(), e: kind.optional() }),
    );
    expect(moduleOpenApi(registry, { title: "t" }).components?.schemas?.O).toEqual({
      type: "object",
      required: ["b"],
      properties: {
        a: { oneOf: [{ $ref: "#/components/schemas/Kind" }, { type: "null" }] },
        b: { oneOf: [{ $ref: "#/components/schemas/Kind" }, { type: "null" }] },
        c: { oneOf: [{ $ref: "#/components/schemas/Kind", description: "C" }, { type: "null" }] },
        d: { oneOf: [{ $ref: "#/components/schemas/Inner" }, { type: "null" }] },
        e: { $ref: "#/components/schemas/Kind" },
      },
    });
  });

  test("a field with #[serde(default)] is not required; a struct type's container default is", () => {
    const registry = new OpenApiRegistry();
    registry.register(
      "D",
      z.object({
        list: serde(z.array(string()), { default: true }),
        flag: serde(bool(), { fieldDefault: true }),
        inner: serde(z.object({ y: string() }), { default: true }),
        field: serde(z.object({ y: string() }), { fieldDefault: true }),
        plain: string(),
      }),
    );
    registry.register("All", z.object({ list: serde(z.array(string()), { default: true }) }));
    const Maps = z.object({
      filters: serde(z.record(z.string(), z.unknown()), { default: true }),
      counts: serde(z.record(z.string(), u16()), { default: true }),
      empty: serde(z.object({}), { default: true }),
      must: z.record(z.string(), string()),
    });
    registry.register("Maps", Maps);
    const schemas = moduleOpenApi(registry, { title: "t" }).components?.schemas;
    expect(schemas?.D?.required).toEqual(["inner", "plain"]);
    // A map's `default` is the field's own, an empty struct's is its container's: the document says what serde reads.
    expect(schemas?.Maps?.required).toEqual(["empty", "must"]);
    expect(deserializeValue({ empty: {}, must: {} }, Maps)).toEqual({ filters: {}, counts: {}, empty: {}, must: {} });
    expect(() => deserializeValue({ must: {} }, Maps)).toThrow();
    expect(propertiesOf(schemas?.D).list).toEqual({ type: "array", items: { type: "string" } });
    expect(schemas?.All).toEqual({ type: "object", properties: { list: { type: "array", items: { type: "string" } } } });
  });

  test("named() names the schema itself: embedders write a $ref and it validates as before", () => {
    const registry = new OpenApiRegistry();
    const Kind = serde(z.enum(["a", "b", "unknown"]), { name: "Kind", other: "unknown" });
    const When = serde(datetime().nullish(), { doubleOption: true });
    expect(named(registry, "Kind", Kind)).toBe(Kind);
    const Body = serde(z.strictObject({ kind: Kind, when: When, list: Kind.optional() }), { name: "Body" });
    registry.register("Body", Body);
    const schemas = moduleOpenApi(registry, { title: "t" }).components?.schemas;
    expect(schemas?.Kind).toEqual({ type: "string", enum: ["a", "b", "unknown"] });
    expect(propertiesOf(schemas?.Body).kind).toEqual({ $ref: "#/components/schemas/Kind" });
    expect(propertiesOf(schemas?.Body).list).toEqual({ $ref: "#/components/schemas/Kind" });
    expect(deserializeValue({ kind: "zzz" }, Body)).toEqual({ kind: "unknown" });
    expect(serdeOf(Kind)).toEqual({ name: "Kind", other: "unknown" });
  });

  test("propertyNames type-checks in .openapi() and is written", () => {
    const registry = new OpenApiRegistry();
    registry.register(
      "M",
      z.object({ map: z.record(z.string(), u16()).openapi({ propertyNames: { type: "string" } }) }),
    );
    expect(propertiesOf(moduleOpenApi(registry, { title: "t" }).components?.schemas?.M).map).toEqual({
      type: "object",
      propertyNames: { type: "string" },
      additionalProperties: { type: "integer", format: "int32", minimum: 0 },
    });
  });

  test("metadata-only documentation: .meta({ type }) replaces the generated schema, .meta({ id }) names it", () => {
    const registry = new OpenApiRegistry();
    registry.register(
      "T",
      z.object({
        a: string().optional().meta({ type: ["string", "null"] }),
        b: string().default("").meta({ type: ["string", "null"] }),
        c: z.array(string()).optional().meta({ type: ["array", "null"], items: { type: "string" } }),
        d: z.enum(["x", "y"]).meta({ id: "MetaKind" }),
      }),
    );
    const schemas = moduleOpenApi(registry, { title: "t" }).components?.schemas;
    expect(schemas?.T?.properties).toEqual({
      a: { type: ["string", "null"] },
      b: { type: ["string", "null"] },
      c: { type: ["array", "null"], items: { type: "string" } },
      d: { $ref: "#/components/schemas/MetaKind" },
    });
    expect(schemas?.MetaKind).toEqual({ type: "string", enum: ["x", "y"] });
  });
});
