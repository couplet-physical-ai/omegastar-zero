import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { z } from "zod";

import { deserializeJson, jsonText, OmzError, parseJson, SerdeError, serde } from "../../core/index.ts";
import { all as builtIns } from "../../server/modules.ts";

import {
  allPermissions,
  fromValue,
  isModuleId,
  isPublic,
  MANIFEST_FILE,
  type Manifest,
  ManifestSchema,
  manifestOf,
  parse,
  prefix,
  problems as manifestProblems,
  serializeManifest,
  wants,
} from "./manifest.ts";

type Json = Record<string, unknown>;

/** `serde_json::from_slice::<Manifest>` through core's serde layer. */
function fromSlice(text: string | Uint8Array): Manifest {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  return manifestOf(deserializeJson(bytes, ManifestSchema, { paths: false }));
}

/** The module's own prefix of every `invalid_manifest` message. */
const INVALID = "the module manifest is not valid: ";

/** Checks that `error` is the module's `422 invalid_manifest` error. */
function expectInvalidManifest(error: unknown, label?: string): void {
  expect(OmzError.from(error).status(), label).toBe(422);
  const body = OmzError.from(error).body().error;
  expect(body.code, label).toBe("invalid_manifest");
  expect(body.hint, label).toBe("Fix omz-module.json; docs/build/service.md lists every field.");
  expect(body.message.startsWith(INVALID), label).toBe(true);
  expect(body.message.length, label).toBeGreaterThan(INVALID.length);
}

/** Whether `fromValue` reads `value` (`ok`) or refuses it with `422 invalid_manifest` (`refused`). */
function fromValueRead(value: unknown): "ok" | "refused" {
  try {
    fromValue(value);
    return "ok";
  } catch (error) {
    expectInvalidManifest(error, JSON.stringify(value));
    return "refused";
  }
}

/** The base manifest with this `runtime.port` (JSON text, read as core's `parseJson` reads it). */
function withPort(text: string): Json {
  return { ...base(), runtime: { port: parseJson(text) } };
}

function base(): Json {
  return {
    id: "procure",
    name: "Procurement",
    version: "0.1.0",
    runtime: { image: "ghcr.io/org/procure:0.1.0", port: 3000 },
    api: { prefix: "/api/v1/procure", openapi: "/api/openapi.json" },
    public_paths: ["/api/v1/procure/portal/*", "/api/v1/procure/ping"],
    ui: { plugin: "/ui/remoteEntry.js" },
    permissions: { "procure:approve": "Approve requests" },
    roles: { member: ["procure:read", "procure:approve"] },
    database: true,
    secrets: ["ENCRYPTION_KEY"],
    connections: ["my-erp"],
    events: { webhook: "/omz/events", types: ["person.created"] },
  };
}

/** `base()` with the value at a JSON pointer replaced. */
function withValue(path: string, value: unknown): Json {
  const manifest = base();
  const parts = path.split("/").slice(1);
  const key = parts.pop() as string;
  let target: Json = manifest;
  for (const part of parts) {
    target = target[part] as Json;
  }
  target[key] = value;
  return manifest;
}

function problems(value: Json): string[] {
  return manifestProblems(fromValue(value));
}

function parseError(value: unknown): { status: number; message: string } {
  try {
    parse(JSON.stringify(value));
  } catch (error) {
    return { status: OmzError.from(error).status(), message: OmzError.from(error).body().error.message };
  }
  throw new Error("parsed");
}

describe("manifest", () => {
  test("a___proto___map_key_stays_a_key", () => {
    // serde's `BTreeMap`s (`permissions`, `roles`) keep any key; the writer must not turn `__proto__` into a prototype.
    const manifest = fromValue({
      ...base(),
      permissions: { "procure:approve": "a" },
      roles: JSON.parse('{"__proto__":["procure:read"],"member":["procure:read"]}') as Json,
    });
    expect(Object.keys(manifest.roles)).toEqual(["__proto__", "member"]);
    const out = serializeManifest(manifest);
    expect(Object.keys(out.roles as object)).toEqual(["__proto__", "member"]);
    expect(jsonText(out)).toContain('"roles":{"__proto__":["procure:read"],"member":["procure:read"]}');
  });

  test("a_full_manifest_is_valid_and_reads_back", () => {
    const parsed = parse(JSON.stringify(base()));
    expect(prefix(parsed)).toBe("/api/v1/procure");
    expect(parsed.runtime.health).toBe("/healthz");
    expect(allPermissions(parsed)).toEqual(["procure:read", "procure:write", "procure:admin", "procure:approve"]);
    expect(serializeManifest(parsed).database).toBe(true);
    expect(parsed.database_driver).toBe("node-postgres");
    expect(Object.hasOwn(serializeManifest(parsed), "database_driver")).toBe(false);
  });

  test("a_libpq_service_says_so_and_only_with_a_database", () => {
    const libpq = withValue("/database_driver", "libpq");
    let parsed = parse(JSON.stringify(libpq));
    expect(parsed.database_driver).toBe("libpq");
    expect(serializeManifest(parsed).database_driver).toBe("libpq");
    const node = withValue("/database_driver", "node-postgres");
    parsed = parse(JSON.stringify(node));
    expect(parsed.database_driver).toBe("node-postgres");
    const without = { ...libpq, database: false };
    const found = problems(without);
    expect(found).toHaveLength(1);
    expect(found[0]?.startsWith("database_driver: ")).toBe(true);
    const unknown = withValue("/database_driver", "odbc");
    expect(parseError(unknown).status).toBe(422);
  });

  test("trim_is_js_trim_and_whitespace_in_names_is_white_space", () => {
    // EDGE (release note): Rust's `str::trim` also trimmed U+0085 and kept U+FEFF; JS `trim` does the reverse.
    const named = (name: string) => problems(withValue("/name", name)).filter((p) => p.startsWith("name:"));
    expect(named("\u0085")).toEqual([]);
    expect(named("\uFEFF")).toHaveLength(1);
    expect(named(" \t ")).toHaveLength(1);
    // Paths and image references refuse Rust's `char::is_whitespace` (`\p{White_Space}`), U+0085 included.
    expect(problems(withValue("/runtime/image", "a\u0085b"))).toContain("runtime.image: must be an image reference");
    expect(problems(withValue("/runtime/image", "a\uFEFFb"))).not.toContain("runtime.image: must be an image reference");
  });

  test("each_bad_field_is_named", () => {
    const cases: [string, unknown, string][] = [
      ["/name", "  ", "name"],
      ["/version", "-1", "version"],
      ["/runtime/binary", "/opt/procure", "runtime"],
      ["/runtime/image", "bad image", "runtime.image"],
      ["/runtime/port", 80, "runtime.port"],
      ["/runtime/health", "healthz", "runtime.health"],
      ["/runtime/sha256", "abc", "runtime.sha256"],
      ["/api/prefix", "/api/v1/other", "api.prefix"],
      ["/api/openapi", "openapi.json", "api.openapi"],
      ["/public_paths", ["/api/v1/other/*"], "public_paths"],
      ["/public_paths", ["/api/v1/procurement"], "public_paths"],
      ["/ui/plugin", "/remoteEntry.js", "ui.plugin"],
      ["/ui/plugin", "/ui/entry.css", "ui.plugin"],
      ["/permissions", { "procure:approve": "a", "other:approve": "x" }, "permissions"],
      ["/permissions", { "procure:approve": "a", "procure:read": "x" }, "permissions"],
      ["/permissions", { "procure:approve": " " }, "permissions"],
      ["/roles", { admin: ["procure:read"] }, "roles"],
      ["/roles", { member: ["people:read"] }, "roles"],
      ["/secrets", ["PORT"], "secrets"],
      ["/secrets", ["DATABASE_CA"], "secrets"],
      ["/secrets", ["OMZ_TOKEN"], "secrets"],
      ["/secrets", ["lower"], "secrets"],
      ["/connections", ["Bad Name"], "connections"],
      ["/events/webhook", "events", "events.webhook"],
      ["/events/types", ["person.exploded"], "events.types"],
    ];
    for (const [path, value, field] of cases) {
      const found = problems(withValue(path, value));
      expect({ path, found: found.length }).toEqual({ path, found: 1 });
      expect({ path, ok: found[0]?.startsWith(`${field}: `) }).toEqual({ path, ok: true });
    }
  });

  test("module_ids_are_short_lowercase_words_the_server_does_not_use", () => {
    const long = `a${"b".repeat(30)}`;
    const longer = `a${"b".repeat(31)}`;
    for (const good of ["procure", "ab", "hello_2", long]) {
      expect({ good, ok: isModuleId(good) }).toEqual({ good, ok: true });
    }
    for (const bad of [
      "p",
      "Procure",
      "2fa",
      "_x",
      "a-b",
      "people",
      "services",
      "catalog",
      "backups",
      "omz",
      "pg_stat",
      longer,
    ]) {
      expect({ bad, ok: isModuleId(bad) }).toEqual({ bad, ok: false });
    }
    const manifest = { ...base(), id: "people" };
    expect(problems(manifest)[0]?.startsWith("id: ")).toBe(true);
  });

  // Not in the Rust tests. v0.2.5 let a service take the id of a built-in module added later, such as crm or audit,
  // whose engine keeps its secrets under that id.
  test("a_service_cannot_take_the_id_of_any_built_in_module", () => {
    const ids = builtIns().map((spec) => spec.id);
    expect(ids).toContain("crm");
    for (const id of ids) {
      const refused = problems({ ...base(), id }).some((problem) => problem.startsWith("id: "));
      expect({ id, refused }).toEqual({ id, refused: true });
    }
  });

  test("a_binary_runtime_needs_an_absolute_place", () => {
    const binary = (value: string): string[] => problems({ ...base(), runtime: { binary: value } });
    for (const good of [
      "https://example.com/procure",
      "http://10.0.0.5/procure",
      "file:///opt/procure",
      "/opt/procure",
    ]) {
      expect({ good, found: binary(good) }).toEqual({ good, found: [] });
    }
    expect(binary("procure")).toHaveLength(1);
    expect(problems({ ...base(), runtime: {} })).toHaveLength(1);
  });

  test("parse_rejects_unknown_fields_and_bad_values", () => {
    const typo = { ...base(), publicPaths: [] };
    expect(parseError(typo).message).toContain("publicPaths");
    const bad = withValue("/id", "people");
    const error = parseError(bad);
    expect(error.status).toBe(422);
    expect(error.message).toContain("id: ");
  });

  test("public_paths_match_exactly_or_by_prefix", () => {
    const manifest = fromValue(base());
    const cases: [string, boolean][] = [
      ["/api/v1/procure/portal", true],
      ["/api/v1/procure/portal/abc", true],
      ["/api/v1/procure/portalx", false],
      ["/api/v1/procure/ping", true],
      ["/api/v1/procure/ping/x", false],
      ["/api/v1/procure/orders", false],
    ];
    for (const [path, pub] of cases) {
      expect({ path, pub: isPublic(manifest, path) }).toEqual({ path, pub });
    }
  });

  test("events_are_wanted_by_type_or_all", () => {
    const manifest = fromValue(base());
    expect(wants(manifest, "person.created")).toBe(true);
    expect(wants(manifest, "person.updated")).toBe(false);
    const all = fromValue(withValue("/events/types", []));
    expect(wants(all, "group.member_added")).toBe(true);
    const none = base();
    delete none.events;
    expect(wants(fromValue(none), "person.created")).toBe(false);
  });
});

describe("manifest parity", () => {
  /** Bytes the Rust code refused (serde_json errors), each for its own reason. */
  const SERDE: string[] = [
    // An unknown field (serde's `deny_unknown_fields`).
    '{"id":"procure","publicPaths":[]}',
    // A repeated field.
    '{"id":"p", "id" :3}',
    // A missing required field.
    '{"id":"p","name":"x","version":"1"\n  }',
    // Ports outside u16, or a float.
    '{"id":"p","name":"x","version":"1","runtime":{"port":-1}}',
    '{"id":"p","name":"x","version":"1","runtime":{"port":1.5e3}}',
    '{"id":"p","name":"x","version":"1","runtime":{"port":70000}}',
    // An unknown enum variant.
    '{"id":"p","name":"x","version":"1","runtime":{},"database_driver":"odbc"}',
    // A struct from an array with too many elements.
    '{"id":"p","name":"x","version":"1","runtime":{},"ui":["/ui/a.js","b"]}',
    // A struct from an array with too few elements.
    '["p","n","1"]',
    // A trailing comma.
    '{"id":"a\\u0001\\"b",}',
    // Trailing characters.
    '{"id":"p","name":"x","version":"1","runtime":{}} x',
    // A lone surrogate escape.
    '{"id":"\\ud800"}',
    // `null` for a string.
    '{"id":null}',
    // No value at all.
    "",
  ];

  test("serde_json refuses what Rust refused, as invalid_manifest", () => {
    for (const text of SERDE) {
      let refused = false;
      try {
        fromSlice(text);
      } catch (error) {
        expect(error, text).toBeInstanceOf(SerdeError);
        refused = true;
      }
      expect(refused, text).toBe(true);
      refused = false;
      try {
        parse(text);
      } catch (error) {
        expectInvalidManifest(error, text);
        refused = true;
      }
      expect(refused, text).toBe(true);
    }
  });

  test("a_map_variant_and_a_struct_from_an_array_read_as_in_rust", () => {
    const parsed = fromSlice('{"id":"p","name":"x","version":"1","runtime":{},"database_driver":{"libpq":null}}');
    expect(JSON.stringify(serializeManifest(parsed))).toBe(
      '{"id":"p","name":"x","version":"1","runtime":{"health":"/healthz"},"api":{},"database":false,"database_driver":"libpq"}',
    );
    expect(manifestProblems(parsed)).toEqual([
      "id: must match ^[a-z][a-z0-9_]{1,30}$ and not be a built-in name",
      "runtime: give either image or binary",
      'database_driver: only means something with "database": true',
    ]);
    const seq = fromSlice('[null,"p","n","1","",[]]');
    expect(JSON.stringify(serializeManifest(seq))).toBe(
      '{"id":"p","name":"n","version":"1","runtime":{"health":"/healthz"},"api":{},"database":false}',
    );
  });

  test("the_example_service_manifest_reads_and_writes_back_as_in_rust", () => {
    const url = new URL(`../../../../examples/hello-service/${MANIFEST_FILE}`, import.meta.url);
    const text = readFileSync(url);
    const parsed = parse(text);
    expect(JSON.stringify(serializeManifest(parsed))).toBe(
      '{"id":"hello","name":"Hello","version":"0.1.0","description":"Send a greeting to a colleague; they get a notification. A service module example.","runtime":{"image":"localhost/omz-hello-service:0.1.0","port":3000,"health":"/healthz"},"api":{"prefix":"/api/v1/hello","openapi":"/openapi.json"},"public_paths":["/api/v1/hello/ping"],"ui":{"plugin":"/ui/remoteEntry.js"},"permissions":{"hello:greet":"Send greetings to people"},"roles":{"member":["hello:read"]},"database":true,"database_driver":"libpq","secrets":["HELLO_SIGNING_KEY"],"events":{"webhook":"/omz/events","types":["person.created","person.deactivated"]}}',
    );
    expect(manifestOf(deserializeJson(text, ManifestSchema))).toEqual(parsed);
  });

  test("the_value_reader_agrees_with_the_serde_layer", () => {
    // `serde_json::from_value` (`fromValue`) and `from_slice` of the same JSON (`fromSlice`, core's serde layer)
    // accept and refuse the same manifests.
    const values: unknown[] = [
      base(),
      { ...base(), publicPaths: [] },
      { ...base(), runtime: { port: 70000 } },
      { ...base(), runtime: { port: -1 } },
      { ...base(), runtime: { port: null, health: "/h" } },
      { ...base(), database_driver: "odbc" },
      { ...base(), database_driver: { libpq: null } },
      { ...base(), database_driver: {} },
      { ...base(), ui: ["/ui/a.js"] },
      { ...base(), ui: [] },
      { ...base(), runtime: [] },
      { ...base(), runtime: ["i", null, null, 3000] },
      { ...base(), ui: null, events: null, $schema: null },
      { ...base(), roles: { member: "x" } },
      { ...base(), roles: { member: ["procure:read"], guest: [] }, permissions: { "procure:b": "b", "procure:a": "a" } },
      { id: "a" },
      ["p", "n", "1", "", "", {}],
      [null, "p", "n", "1", "", []],
      { ...base(), api: [] },
      { ...base(), events: { types: [] } },
      { ...base(), events: { webhook: "/e" } },
      // Values read back from jsonb: `3000.0` is a float (core's F64), big integers are raw JSON.
      { ...base(), runtime: { port: parseJson("3000.0") } },
      { ...base(), runtime: { port: parseJson("3000") } },
      { ...base(), runtime: { port: parseJson("18446744073709551615") } },
    ];
    for (const value of values) {
      let fromJson: string;
      try {
        fromJson = JSON.stringify(fromSlice(jsonText(value)));
      } catch {
        fromJson = "error";
      }
      let fromVal: string;
      try {
        fromVal = JSON.stringify(fromValue(value));
      } catch {
        fromVal = "error";
      }
      expect({ value, fromVal }).toEqual({ value, fromVal: fromJson });
    }
    // Refused: a struct from a too long array, an empty map or a map variant with a value, a float port.
    expect(fromValueRead({ ...base(), ui: ["/ui/a.js", "b"] })).toBe("refused");
    expect(fromValueRead({ ...base(), database_driver: {} })).toBe("refused");
    expect(fromValueRead({ ...base(), database_driver: { libpq: 1 } })).toBe("refused");
    // Every field of `Runtime` has a default, so an empty array is a `Runtime`; `Ui` has none.
    expect(fromValueRead({ ...base(), runtime: [] })).toBe("ok");
    expect(fromValueRead({ ...base(), ui: [] })).toBe("refused");
    expect(fromValueRead({ ...base(), runtime: { port: -0 } })).toBe("refused");
  });

  test("core's serde layer reads a manifest field exactly, path included", () => {
    const Body = serde(z.object({ manifest: ManifestSchema.nullish() }), { name: "InstallBody" });
    /** The path of the field the serde layer refused `text` at (`undefined` when it reads). */
    const refusedAt = (text: string): string | undefined => {
      try {
        deserializeJson(new TextEncoder().encode(text), Body);
        return undefined;
      } catch (error) {
        expect(error, text).toBeInstanceOf(SerdeError);
        return (error as SerdeError).path;
      }
    };
    expect(refusedAt('{"manifest":{"id":"p","name":"x","version":"1","runtime":{"port":3000.0}}}')).toBe(
      "manifest.runtime.port",
    );
    expect(refusedAt('{"manifest":{"id":"p","name":"x","version":"1"}}')).toBe("manifest");
    expect(
      refusedAt('{"manifest":{"id":"p","name":"x","version":"1","runtime":{},"database_driver":{"libpq":null},"x":1}}'),
    ).toBe("manifest.x");
    const raw = deserializeJson(
      new TextEncoder().encode('{"manifest":{"id":"p","name":"x","version":"1","runtime":{"port":3000},"ui":null,"permissions":{"p:b":"b","p:a":"a"}}}'),
      Body,
    );
    expect(JSON.stringify(raw.manifest == null ? null : manifestOf(raw.manifest))).toBe(
      JSON.stringify(fromValue({ id: "p", name: "x", version: "1", runtime: { port: 3000 }, permissions: { "p:b": "b", "p:a": "a" } })),
    );
  });

  test("parsed values keep serde_json's numbers", () => {
    // A float `3000.0` is no u16, nor are integers beyond 2^53 or below 0.
    expect(fromValueRead(withPort("3000.0"))).toBe("refused");
    expect(fromValueRead(withPort("9007199254740993"))).toBe("refused");
    expect(fromValueRead(withPort("3000"))).toBe("ok");
    expect(fromValueRead(withPort("-1"))).toBe("refused");
  });

  test("the_pg_tests_manifest_reads", () => {
    const id = "hello";
    const manifest = fromValue({
      id,
      name: "Svc",
      version: "1.0.0",
      runtime: { binary: "/nonexistent/svc", health: "/healthz" },
      api: { openapi: "/openapi.json" },
      public_paths: [`/api/v1/${id}/public/*`],
      ui: { plugin: "/ui/remoteEntry.js" },
      permissions: { [`${id}:greet`]: "Greet" },
      roles: { member: [`${id}:read`] },
      events: { webhook: "/omz/events" },
    });
    expect(manifestProblems(manifest)).toEqual([]);
    expect(allPermissions(manifest)).toEqual(["hello:read", "hello:write", "hello:admin", "hello:greet"]);
    expect(isPublic(manifest, "/api/v1/hello/public/ping")).toBe(true);
    expect(wants(manifest, "person.created")).toBe(true);
  });
});
