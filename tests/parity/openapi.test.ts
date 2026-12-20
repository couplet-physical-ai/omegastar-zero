import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { asObject, type Json, type JsonObject } from "./lib/json.ts";
import { diffOpenApi, inModule, operations, ownerOf, type OpenApiOptions } from "./lib/openapi.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const GOLDEN = join(import.meta.dir, "golden");

function small(): JsonObject {
  return JSON.parse(readFileSync(join(FIXTURES, "openapi-small.json"), "utf8")) as JsonObject;
}

function paths(doc: JsonObject): JsonObject {
  return doc.paths as JsonObject;
}

function op(doc: JsonObject, path: string, method: string): JsonObject {
  return asObject(asObject(paths(doc)[path])[method]);
}

const opts = (extra: Partial<OpenApiOptions> = {}): OpenApiOptions => ({ actualLabel: "actual", goldenLabel: "golden", ...extra });

function errors(golden: Json, actual: Json, extra: Partial<OpenApiOptions> = {}) {
  return diffOpenApi(golden, actual, opts(extra)).findings.filter((f) => f.severity === "error");
}

describe("openapi diff", () => {
  test("a document equals itself; info.version is ignored", () => {
    const g = small();
    const a = small();
    (a.info as JsonObject).version = "0.3.0";
    const s = diffOpenApi(g, a, opts());
    expect(s.findings).toEqual([]);
    expect(s.stats.operations).toBe("7 golden / 7 actual / 7 compared");
  });

  test("renaming a component and inlining another is not an error, only a component-name warning", () => {
    const g = small();
    const a = small();
    const schemas = asObject(asObject(a.components).schemas);
    schemas.PersonDto = schemas.Person as Json;
    delete schemas.Person;
    const text = JSON.stringify(a).replaceAll("#/components/schemas/Person\"", "#/components/schemas/PersonDto\"");
    const renamed = JSON.parse(text) as JsonObject;
    // Inline the NewPerson body.
    const body = asObject(asObject(asObject(op(renamed, "/api/v1/people", "post").requestBody).content)["application/json"]);
    body.schema = asObject(asObject(renamed.components).schemas).NewPerson as Json;
    const s = diffOpenApi(g, renamed, opts());
    expect(s.findings.filter((f) => f.severity === "error")).toEqual([]);
    expect(s.findings.map((f) => f.field)).toEqual(["schemas names"]);
    expect(s.findings[0]?.message).toBe("only in golden: Person; only in actual: PersonDto");
  });

  test("a type written in another form is a BEHAVIOUR error with the pointer", () => {
    const g = small();
    const a = small();
    const list = asObject(asObject(asObject(a.components).schemas).PersonList);
    asObject(asObject(list.properties).next_cursor).type = ["null", "string"];
    asObject(asObject(asObject(a.components).schemas).Kind).type = ["string"];
    const found = errors(g, a);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((f) => (f.class ?? "behaviour") === "behaviour")).toBe(true);
    const messages = found.map((f) => `${f.goldenAt ?? f.pointer} ${f.message}`);
    expect(messages).toContain("/components/schemas/PersonList/properties/next_cursor/type same types in another order");
    expect(messages).toContain("/components/schemas/Kind/type same type written as a string in golden and as a one-item list in actual");
  });

  test("an added and a removed path are reported, with a hint for a renamed path parameter", () => {
    const g = small();
    const a = small();
    const p = paths(a);
    p["/api/v1/people/{person_id}"] = p["/api/v1/people/{id}"] as Json;
    delete p["/api/v1/people/{id}"];
    p["/api/v1/people/export"] = { get: { operationId: "people.export", responses: { "200": { description: "CSV" } } } };
    const e = errors(g, a);
    const byOp = e.map((f) => `${f.group.join(" | ")}: ${f.message}`);
    expect(byOp).toContain(
      "/api/v1/people/{id} | GET people.get: only in golden (actual has people.get at GET /api/v1/people/{person_id})",
    );
    expect(byOp).toContain("/api/v1/people/export | GET people.export: only in actual");
    expect(byOp).toContain("/api/v1/people/{person_id} | DELETE people.delete: only in actual");
  });

  test("a changed parameter is an error at its pointer", () => {
    const g = small();
    const a = small();
    const params = op(a, "/api/v1/people", "get").parameters as JsonObject[];
    (params[1] as JsonObject).schema = { type: "string" };
    (params[0] as JsonObject).required = true;
    const e = errors(g, a);
    expect(e.map((f) => [f.field, f.pointer])).toEqual([
      ["parameter query cursor required", "/paths/~1api~1v1~1people/get/parameters/0/required"],
      ["parameter query limit schema /type", "/paths/~1api~1v1~1people/get/parameters/1/schema/type"],
      ["parameter query limit schema /format", "/paths/~1api~1v1~1people/get/parameters/1/schema/format"],
      ["parameter query limit schema /minimum", "/paths/~1api~1v1~1people/get/parameters/1/schema/minimum"],
    ]);
  });

  test("parameter order, request body, responses, extensions and security", () => {
    const g = small();
    const a = small();
    (op(a, "/api/v1/people", "get").parameters as Json[]).reverse();
    asObject(op(a, "/api/v1/people", "post").requestBody).required = false;
    delete asObject(op(a, "/api/v1/people", "post").responses)["409"];
    delete op(a, "/api/v1/people/{id}", "delete")["x-omz-destructive"];
    op(a, "/api/auth/login", "post").security = [];
    const fields = errors(g, a).map((f) => f.field);
    expect(fields).toEqual(["parameters order", "requestBody required", "responses", "x-omz-destructive", "security"]);
  });

  test("a difference in a shared component is reported once, with every operation that reaches it", () => {
    const g = small();
    const a = small();
    asObject(asObject(asObject(asObject(a.components).schemas).Person).properties).name = { type: "integer" };
    const e = errors(g, a);
    expect(e).toHaveLength(1);
    expect(e[0]?.group).toEqual(["components", "#/components/schemas/Person"]);
    expect(e[0]?.field).toBe("/properties/name/type");
    expect(e[0]?.also).toEqual(["GET /api/v1/people", "POST /api/v1/people", "GET /api/v1/people/{id}"]);
  });

  test("prose is binding: summaries, parameter docs, schema descriptions and examples are BEHAVIOUR errors", () => {
    const g = small();
    const a = small();
    op(a, "/api/v1/people", "get").summary = "List all people";
    const limit = (op(a, "/api/v1/people", "get").parameters as JsonObject[])[1] as JsonObject;
    limit.description = "At most 50";
    (limit.schema as JsonObject).example = 20;
    const found = diffOpenApi(g, a, opts()).findings;
    expect(found.map((f) => [f.severity, f.class ?? "behaviour", f.field])).toEqual([
      ["error", "behaviour", "summary"],
      ["error", "behaviour", "parameter query limit schema /example"],
      ["error", "behaviour", "parameter query limit description"],
    ]);
  });

  test("a document without paths cannot be checked", () => {
    expect(diffOpenApi(small(), { openapi: "3.1.0" }, opts()).failure).toBe("the actual document has no `paths` object");
  });
});

describe("module slicing", () => {
  test("ownership follows the operationId prefix", () => {
    expect(ownerOf("auth.login", "/api/auth/login")).toBe("access");
    expect(ownerOf("me.password_change", "/api/me/password")).toBe("access");
    expect(ownerOf("keys.create", "/api/keys")).toBe("access");
    expect(ownerOf("server.update", "/api/v1/server/update")).toBe("setup");
    expect(ownerOf("x.parts.list", "/api/v1/x/parts")).toBe("platform");
    expect(ownerOf("hello.greetings_list", "/api/v1/hello/greetings")).toBe("services");
    expect(ownerOf("chat.send", "/api/v1/chat-send")).toBe("chat");
    expect(ownerOf(undefined, "/api/v1/people/x")).toBe("people");
    expect(ownerOf(undefined, "/api/me")).toBe("access");
  });

  test("module ids, crate names and operationId prefixes select slices", () => {
    expect(inModule("identity", "auth.login", "/api/auth/login")).toBe(true);
    expect(inModule("omz-vault", "passwords.status", "/api/v1/passwords/status")).toBe(true);
    expect(inModule("hello", "hello.greetings_list", "/api/v1/hello/greetings")).toBe(true);
    expect(inModule("people", "hello.greetings_list", "/api/v1/hello/greetings")).toBe(false);
    const doc = small();
    const ids = (m: string) => operations(doc, m).map((o) => o.id);
    expect(ids("people")).toEqual(["people.list", "people.create", "people.get", "people.delete"]);
    expect(ids("access")).toEqual(["auth.login"]);
    expect(ids("platform")).toEqual(["x.parts.list"]);
    expect(ids("services")).toEqual(["hello.greetings_list"]);
    expect(ids("x.parts")).toEqual(["x.parts.list"]);
  });

  test("a slice ignores differences outside the module and keeps only the tags and components it uses", () => {
    const g = small();
    const a = small();
    delete paths(a)["/api/auth/login"];
    (a.tags as Json[]).pop();
    expect(diffOpenApi(g, a, opts({ module: "people" })).findings).toEqual([]);
    expect(diffOpenApi(g, a, opts({ module: "access" })).findings.map((f) => f.message)).toEqual(["only in golden"]);
  });

  test("an unknown module that selects nothing is a failure", () => {
    expect(diffOpenApi(small(), small(), opts({ module: "nope" })).failure).toContain('module "nope" selects no operation');
  });
});

describe("golden/openapi.json", () => {
  const golden = JSON.parse(readFileSync(join(GOLDEN, "openapi.json"), "utf8")) as Json;

  test("compared with itself: zero differences", () => {
    const s = diffOpenApi(golden, structuredClone(golden), opts());
    expect(s.findings).toEqual([]);
    expect(s.failure).toBeUndefined();
  });

  test("--module people slices a non-empty set", () => {
    const people = operations(golden, "people");
    expect(people.length).toBeGreaterThan(0);
    expect(people.every((o) => o.id?.startsWith("people."))).toBe(true);
    expect(diffOpenApi(golden, golden, opts({ module: "people" })).findings).toEqual([]);
  });

  test("every operation belongs to a module, and the slices partition the document", () => {
    const all = operations(golden);
    expect(all.every((o) => ownerOf(o.id, o.path) !== undefined)).toBe(true);
    const modules = [...new Set(all.map((o) => ownerOf(o.id, o.path) as string))];
    expect(modules.reduce((n, m) => n + operations(golden, m).length, 0)).toBe(all.length);
  });
});

describe(
  "each module's slice of the served document against its own spec().openapi (golden/openapi-<id>.json)",
  () => {
    const index = JSON.parse(readFileSync(join(GOLDEN, "openapi-modules-index.json"), "utf8")) as JsonObject[];
    // openapi-static.json contains the served document without config APIs or service modules.
    // Each operation comes from a built-in module's spec().openapi.
    const merged = JSON.parse(readFileSync(join(GOLDEN, "openapi-static.json"), "utf8")) as JsonObject;
    const mergedSchemas = asObject(asObject(merged.components).schemas);
    const fragments = new Map(
      index
        .map((e) => String(e.id))
        .map((id) => [id, JSON.parse(readFileSync(join(GOLDEN, `openapi-${id}.json`), "utf8")) as JsonObject] as const),
    );

    test("the merged components are the fragments' components merged first-wins, in module order", () => {
      // utoipa's OpenApi::merge keeps the first schema of a name: a later module's schema of the same
      // name is dropped, and its $refs then resolve to the earlier module's schema.
      const firstWins: JsonObject = {};
      for (const fragment of fragments.values()) {
        for (const [name, schema] of Object.entries(asObject(asObject(fragment.components).schemas))) {
          if (!Object.hasOwn(firstWins, name)) firstWins[name] = schema;
        }
      }
      expect(Object.keys(mergedSchemas).toSorted()).toEqual(Object.keys(firstWins).toSorted());
      for (const [name, schema] of Object.entries(firstWins)) expect([name, mergedSchemas[name]]).toEqual([name, schema]);
    });

    for (const [id, fragment] of fragments) {
      test(`module ${id}`, () => {
        const own = operations(fragment).map((o) => `${o.method} ${o.path} ${o.id}`).toSorted();
        const sliced = operations(merged, id).map((o) => `${o.method} ${o.path} ${o.id}`).toSorted();
        expect(sliced).toEqual(own);
        // The documents should be structurally equal except where first-wins merging changes a `$ref` target.
        // An earlier module's schema shadows a later schema with the same name.
        // A reference missing from the module fragment can resolve to that earlier schema in the merged document.
        const fragmentSchemas = asObject(asObject(fragment.components).schemas);
        const shadowed = new Set(
          Object.entries(fragmentSchemas)
            .filter(([name, schema]) => JSON.stringify(mergedSchemas[name]) !== JSON.stringify(schema))
            .map(([name]) => `#/components/schemas/${name}`),
        );
        const s = diffOpenApi(fragment, merged, opts({ module: id }));
        expect(s.failure).toBeUndefined();
        const unexplained = s.findings.filter((f) => {
          const dangling = /^golden: unresolved \$ref #\/components\/schemas\/(\S+)$/.exec(f.message ?? "");
          if (dangling?.[1] !== undefined) return !(dangling[1] in mergedSchemas) || dangling[1] in fragmentSchemas;
          if (f.group[0] !== "components") return true;
          if (f.field === "schemas names") return shadowed.size === 0 && !s.findings.some((x) => x.message?.startsWith("golden: unresolved"));
          const heading = f.group[1] ?? "";
          return ![...shadowed].some((name) => heading === name || heading.startsWith(`${name} `));
        });
        expect(unexplained).toEqual([]);
      });
    }
  },
);

describe(
  "golden/openapi.json = openapi-static.json + the sample config API + the hello service",
  () => {
    test("only the documented additions differ", () => {
      const statics = JSON.parse(readFileSync(join(GOLDEN, "openapi-static.json"), "utf8")) as Json;
      const full = JSON.parse(readFileSync(join(GOLDEN, "openapi.json"), "utf8")) as Json;
      const s = diffOpenApi(statics, full, opts());
      const added = s.findings.filter((f) => f.field === "operation").map((f) => `${f.message} ${f.group[1]}`);
      expect(added.length).toBeGreaterThan(0);
      expect(added.every((a) => /^only in actual [A-Z]+ (x\.parity-sample\.|hello\.)/.test(a))).toBe(true);
      const rest = s.findings.filter((f) => f.field !== "operation").map((f) => `${f.field}: ${f.message}`);
      expect(rest).toEqual([
        "schemas names: only in actual: XParitySample, XParitySampleNew, XParitySamplePatch, hello.Caller, hello.Greeting, hello.GreetingList, hello.NewGreeting",
        "tags: only in actual: hello",
      ]);
    });
  },
);
