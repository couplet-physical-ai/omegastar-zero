import { describe, expect, test } from "bun:test";

import { f64, parseJson } from "../../core/json.ts";
import people from "../../core/testdata/openapi/people.json";
import {
  type ApiRequest,
  decodeFiles,
  filesSchema,
  guessType,
  type Location,
  MAX_FILES_BYTES,
  formData,
  type Operation,
  operations,
  OpsError,
  type OpsErrorDetail,
  Part,
  type Payload,
  type Required,
  resolve,
} from "./ops.ts";

function spec(): Record<string, unknown> {
  return {
    paths: {
      "/api/v1/people/{id}": {
        parameters: [{ name: "id", in: "path", schema: { type: "string", format: "uuid" } }],
        get: { operationId: "people.get", summary: "Read a person", description: "With teams." },
        patch: {
          operationId: "people.update",
          parameters: [{ $ref: "#/components/parameters/Fields" }],
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/Patch" } } } },
        },
        delete: { summary: "no operation id, skipped" },
      },
      "/api/v1/people": {
        get: {
          operationId: "people.list",
          parameters: [
            { name: "search", in: "query", description: "Name or email", schema: { type: "string" } },
            { name: "limit", in: "query", required: false, schema: { type: "integer" } },
            { name: "x-trace", in: "header", schema: { type: "string" } },
          ],
        },
        post: {
          operationId: "people.photo_upload",
          requestBody: { required: true, content: { "multipart/form-data": { schema: { $ref: "#/components/schemas/Photo" } } } },
        },
      },
      "/api/v1/people/import": {
        post: {
          operationId: "people.import",
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { type: "object" } },
              "multipart/form-data": {
                schema: {
                  type: "object",
                  properties: { sheets: { type: "array", items: { type: "string", contentMediaType: "text/csv" } } },
                },
              },
            },
          },
        },
      },
      "/api/v1/people/{id}/card": {
        post: {
          operationId: "people.card_upload",
          parameters: [{ name: "id", in: "path", schema: { type: "string" } }],
          requestBody: {
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  properties: { id: { type: "string" }, label: { type: "string" }, file: { type: "string", format: "binary" } },
                },
              },
            },
          },
        },
      },
    },
    components: {
      parameters: { Fields: { name: "fields", in: "query", schema: { $ref: "#/components/schemas/Fields" } } },
      schemas: {
        Fields: { type: "array", items: { type: "string" } },
        Patch: { type: "object", properties: { name: { type: "string" }, manager: { $ref: "#/components/schemas/Ref" } } },
        Ref: { type: "object", properties: { id: { type: "string" } } },
        Photo: { type: "object", properties: { file: { type: "string", format: "binary" }, caption: { type: "string" } } },
        Tree: { type: "object", properties: { child: { $ref: "#/components/schemas/Tree" } } },
      },
    },
  };
}

function op(id: string): Operation {
  const found = operations(spec()).find((o) => o.id === id);
  if (found === undefined) {
    throw new Error(`no operation ${id}`);
  }
  return found;
}

/** `Ok(value)` or `Err(detail)`, so cases compare like the Rust `Result`s. */
type Outcome<T> = { ok: T } | { err: OpsErrorDetail };

function outcome<T>(run: () => T): Outcome<T> {
  try {
    return { ok: run() };
  } catch (error) {
    if (error instanceof OpsError) {
      return { err: error.detail };
    }
    throw error;
  }
}

/** The text serde_json writes for a `Value`: compact, keys sorted. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(sortedJson).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${sortedJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

const bytes = (text: string) => new TextEncoder().encode(text);

test("people delete is a destructive tool", () => {
  const found = operations(people).find((o) => o.id === "people.delete");
  expect(found).toBeDefined();
  const del = found as Operation;
  expect(del.toolName()).toBe("people_delete");
  expect([del.method, del.path, del.effect]).toEqual(["DELETE", "/api/v1/people/{id}", "Destructive"]);
  expect(del.params.some((param) => param.name === "id")).toBe(true);
});

test("reads every operation with an id", () => {
  const ids = operations(spec()).map((o) => [o.id, o.method, o.path]);
  expect(ids).toEqual([
    ["people.card_upload", "POST", "/api/v1/people/{id}/card"],
    ["people.get", "GET", "/api/v1/people/{id}"],
    ["people.import", "POST", "/api/v1/people/import"],
    ["people.list", "GET", "/api/v1/people"],
    ["people.photo_upload", "POST", "/api/v1/people"],
    ["people.update", "PATCH", "/api/v1/people/{id}"],
  ]);
  expect(operations({}).length).toBe(0);
});

test("tool schemas", () => {
  const cases: [string, string, string, unknown][] = [
    [
      "people.get",
      "people_get",
      "Read a person\n\nWith teams.",
      { type: "object", properties: { id: { type: "string", format: "uuid" } }, required: ["id"] },
    ],
    [
      "people.list",
      "people_list",
      "",
      { type: "object", properties: { search: { type: "string", description: "Name or email" }, limit: { type: "integer" } } },
    ],
    [
      "people.update",
      "people_update",
      "",
      {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          fields: { type: "array", items: { type: "string" } },
          body: {
            type: "object",
            properties: { name: { type: "string" }, manager: { type: "object", properties: { id: { type: "string" } } } },
          },
        },
        required: ["id", "body"],
      },
    ],
    [
      "people.photo_upload",
      "people_photo_upload",
      "",
      { type: "object", properties: { caption: { type: "string" }, files: filesSchema(["file"]) }, required: ["files"] },
    ],
    [
      "people.import",
      "people_import",
      "",
      { type: "object", properties: { body: { type: "object" }, files: filesSchema(["sheets"]) } },
    ],
  ];
  for (const [id, name, about, schema] of cases) {
    const found = op(id);
    expect(found.toolName()).toBe(name);
    expect(found.about()).toBe(about);
    expect(found.inputSchema()).toEqual(schema as Record<string, unknown>);
    expect(JSON.stringify(found.inputSchema())).toBe(sortedJson(schema));
  }
});

test("about uses whichever text exists", () => {
  const found = op("people.get");
  found.summary = "";
  expect(found.about()).toBe("With teams.");
  found.summary = "Read";
  found.description = "";
  expect(found.about()).toBe("Read");
});

test("params keep location and requiredness", () => {
  const seen: [string, Location, Required][] = op("people.update").params.map((p) => [p.name, p.location, p.required]);
  expect(seen).toEqual([
    ["id", "Path", "Yes"],
    ["fields", "Query", "No"],
  ]);
});

function nodes(value: unknown): number {
  if (Array.isArray(value)) {
    return 1 + value.reduce((sum: number, item) => sum + nodes(item), 0);
  }
  if (typeof value === "object" && value !== null) {
    return 1 + Object.values(value).reduce((sum: number, item) => sum + nodes(item), 0);
  }
  return 1;
}

test("recursive refs expand once", () => {
  const doc = spec();
  expect(resolve(doc, { $ref: "#/components/schemas/Tree" })).toEqual({ type: "object", properties: { child: {} } });
  const mutual = {
    components: {
      schemas: {
        A: { properties: { b: { $ref: "#/components/schemas/B" } } },
        B: { properties: { a: { $ref: "#/components/schemas/A" }, also: { $ref: "#/components/schemas/C" } } },
        C: { type: "string" },
      },
    },
  };
  expect(resolve(mutual, { $ref: "#/components/schemas/A" })).toEqual({
    properties: { b: { properties: { a: {}, also: { type: "string" } } } },
  });
  const twice = { x: { $ref: "#/components/schemas/C" }, y: { $ref: "#/components/schemas/C" } };
  expect(resolve(mutual, twice)).toEqual({ x: { type: "string" }, y: { type: "string" } });
  expect(resolve(doc, { $ref: "#/nowhere" })).toEqual({});
  const list = resolve(doc, [{ $ref: "#/components/schemas/Ref" }, 1]) as Record<string, unknown>[];
  expect(list[0]?.type).toBe("object");
});

test("wide schemas stop at the size cap", () => {
  const schemas: Record<string, unknown> = {};
  for (let i = 0; i < 30; i += 1) {
    const next = { $ref: `#/components/schemas/S${i + 1}` };
    schemas[`S${i}`] = { properties: { l: next, r: next } };
  }
  const doc = { components: { schemas } };
  const size = nodes(resolve(doc, { $ref: "#/components/schemas/S0" }));
  expect(size).toBeGreaterThanOrEqual(5_000);
  expect(size).toBeLessThanOrEqual(10_000);
});

function get(uri: string): ApiRequest {
  return { method: "GET", uri, body: null };
}

describe("requests", () => {
  test("from arguments", () => {
    const cases: [string, Record<string, unknown>, Outcome<ApiRequest>][] = [
      ["people.get", { id: "a/b c" }, { ok: get("/api/v1/people/a%2Fb%20c") }],
      ["people.list", {}, { ok: get("/api/v1/people") }],
      ["people.list", { search: "ann&bo", limit: 5 }, { ok: get("/api/v1/people?search=ann%26bo&limit=5") }],
      ["people.list", { search: null }, { ok: get("/api/v1/people") }],
      [
        "people.update",
        { id: "7", body: { name: "x" }, fields: ["a", "b"] },
        {
          ok: {
            method: "PATCH",
            uri: "/api/v1/people/7?fields=%5B%22a%22%2C%22b%22%5D",
            body: { kind: "Json", value: { name: "x" } },
          },
        },
      ],
      ["people.get", {}, { err: { kind: "Missing", name: "id" } }],
      ["people.update", { id: "7" }, { err: { kind: "Missing", name: "body" } }],
      ["people.get", { id: "7", x: 1 }, { err: { kind: "Unknown", name: "x" } }],
      ["people.get", { id: "7", body: {} }, { ok: get("/api/v1/people/7") }],
      ["people.get", { id: "7", body: null }, { ok: get("/api/v1/people/7") }],
      ["people.get", { id: "7", body: { name: "x" } }, { err: { kind: "NoBody", op: "people.get" } }],
    ];
    for (const [id, input, expected] of cases) {
      expect(outcome(() => op(id).request(structuredClone(input), []))).toEqual(expected);
    }
  });

  test("errors read as in Rust", () => {
    expect(OpsError.missing("id").message).toBe("missing required argument `id`");
    expect(OpsError.unknown("x").message).toBe("unknown argument `x`");
    expect(OpsError.invalid("files", "must be an array").message).toBe("invalid `files`: must be an array");
    expect(OpsError.tooLarge(MAX_FILES_BYTES).message).toBe("the files hold more than 26214400 bytes");
    expect(OpsError.both().message).toBe("send either `body` or files and form fields, not both");
    expect(OpsError.noBody("people.get").message).toBe(
      "`people.get` takes no request body; give its parameters as arguments of their own",
    );
    expect(OpsError.both().kind).toBe("Both");
    expect(OpsError.both()).toBeInstanceOf(Error);
  });
});

function formRequest(id: string, input: Record<string, unknown>, files: Part[]): Outcome<Payload | null> {
  return outcome(() => op(id).request(input, files).body);
}

function png(data: Uint8Array): Part {
  return Part.file("file", "me.png", null, data);
}

test("uploads take files and text fields", () => {
  const photo = op("people.photo_upload");
  expect(photo.form?.files).toEqual(["file"]);
  expect(photo.form?.fields).toEqual([["caption", { type: "string" }]]);
  expect(op("people.import").form?.files).toEqual(["sheets"]);
  expect(op("people.get").form).toBeNull();
  const cases: [Record<string, unknown>, Part[], Outcome<Payload | null>][] = [
    [
      { caption: "hi", files: [{ field: "file", filename: "me.png", content_base64: "AAE=" }] },
      [],
      { ok: { kind: "Form", parts: [Part.text("caption", "hi"), png(new Uint8Array([0, 1]))] } },
    ],
    [{ caption: 5 }, [png(bytes("x"))], { ok: { kind: "Form", parts: [Part.text("caption", "5"), png(bytes("x"))] } }],
    [{}, [], { err: { kind: "Missing", name: "files" } }],
    [{ body: {} }, [], { err: { kind: "Missing", name: "files" } }],
    [{ body: { a: 1 } }, [png(bytes("x"))], { err: { kind: "NoBody", op: "people.photo_upload" } }],
  ];
  for (const [input, files, expected] of cases) {
    expect(formRequest("people.photo_upload", input, files)).toEqual(expected);
  }
});

test("json or form when an operation takes both", () => {
  const sheet = Part.file("sheets", "a.csv", "text/csv", bytes("a,b"));
  const cases: [Record<string, unknown>, Part[], Outcome<Payload | null>][] = [
    [{ body: { a: 1 } }, [], { ok: { kind: "Json", value: { a: 1 } } }],
    [{}, [], { err: { kind: "Missing", name: "body" } }],
    [{}, [sheet], { ok: { kind: "Form", parts: [sheet] } }],
    [{ body: { a: 1 } }, [sheet], { err: { kind: "Both" } }],
  ];
  for (const [input, files, expected] of cases) {
    expect(formRequest("people.import", input, files)).toEqual(expected);
  }
  expect(formRequest("people.get", { id: "7" }, [png(bytes("x"))])).toEqual({ err: { kind: "Unknown", name: "files" } });
});

function file(content: string): Record<string, unknown> {
  return { field: "file", filename: "a", content_base64: content };
}

test("base64 files are checked and capped", () => {
  const invalid = (input: Record<string, unknown>) => {
    const result = formRequest("people.photo_upload", input, []);
    if (!("err" in result) || result.err.kind !== "Invalid") {
      throw new Error(`not invalid: ${JSON.stringify(result)}`);
    }
    return `${result.err.name}: ${result.err.reason}`;
  };
  expect(invalid({ files: {} })).toBe("files: must be an array");
  expect(invalid({ files: [{ field: "file", filename: "a.png" }] })).toBe(
    "files: each file needs field, filename and content_base64",
  );
  expect(invalid({ files: [{ field: "file", filename: "a.png", content_base64: "%%" }] })).toStartWith(
    "files: a.png is not base64",
  );
  const typed = { files: [{ field: "file", filename: "a", content_base64: "", content_type: "image/webp" }] };
  expect(formRequest("people.photo_upload", typed, [])).toEqual({
    ok: { kind: "Form", parts: [Part.file("file", "a", "image/webp", new Uint8Array())] },
  });
  const shortOfCap = "A".repeat(Math.floor(MAX_FILES_BYTES / 3) * 4);
  const atCap = { files: [file(shortOfCap), file("AA==")] };
  expect("ok" in formRequest("people.photo_upload", atCap, [])).toBe(true);
  const over = { files: [file(shortOfCap), file("AAA=")] };
  expect(formRequest("people.photo_upload", over, [])).toEqual({ err: { kind: "TooLarge", limit: MAX_FILES_BYTES } });
});

function reason(content: string): string {
  try {
    decodeFiles([{ field: "f", filename: "x", content_base64: content }]);
    return "decoded";
  } catch (error) {
    return (error as OpsError).message;
  }
}

test("base64 the base64 crate refused is refused (the text after the colon is the runtime's)", () => {
  for (const input of ["%%", "AAAAA", "AA=", "AB==", "AA=A", "Zm9v YmE=", "Zm9vYmE"]) {
    expect(reason(input)).toStartWith("invalid `files`: x is not base64: ");
  }
  expect(decodeFiles([{ field: "f", filename: "x", content_base64: "Zm9vYmE=" }])[0]?.data).toEqual(bytes("fooba"));
});

test("content types come from the extension", () => {
  const cases = [
    ["a.png", "image/png"],
    ["a.JPG", "image/jpeg"],
    ["a.jpeg", "image/jpeg"],
    ["a.webp", "image/webp"],
    ["a.gif", "image/gif"],
    ["a.pdf", "application/pdf"],
    ["notes.txt", "text/plain"],
    ["README.md", "text/plain"],
    ["b.zip", "application/zip"],
    ["b.tar.gz", "application/gzip"],
    ["b.tgz", "application/gzip"],
    ["png", "application/octet-stream"],
    ["a.bin", "application/octet-stream"],
  ];
  for (const [name, expected] of cases) {
    expect(guessType(name as string)).toBe(expected as string);
  }
});

test("multipart bodies are a FormData: text fields and files", async () => {
  const parts = [Part.text('ti"tle', "a\r\nb"), Part.file("file", "x\ny.png", null, bytes("omz-form-0"))];
  const form = formData(parts);
  expect([...form.keys()]).toEqual(['ti"tle', "file"]);
  expect(form.get('ti"tle')).toBe("a\r\nb");
  const upload = form.get("file") as File;
  expect([upload.name, upload.type, await upload.text()]).toEqual(["x\ny.png", "image/png", "omz-form-0"]);
  expect([...formData([]).keys()]).toEqual([]);
});


test("text fields named like a parameter stay parameters", () => {
  const card = Part.file("file", "c.png", null, bytes("c"));
  const request = op("people.card_upload").request({ id: "7", label: "Ann" }, [card]);
  expect(request).toEqual({
    method: "POST",
    uri: "/api/v1/people/7/card",
    body: { kind: "Form", parts: [Part.text("label", "Ann"), card] },
  });
  expect((op("people.card_upload").inputSchema().properties as Record<string, unknown>).id).toEqual({ type: "string" });
});

test("the files schema names the expected fields", () => {
  const named = filesSchema(["file", "cover"]);
  expect(named.description).toBe("Files sent as multipart/form-data, at most 25 MiB in all. Fields: file, cover.");
  expect(filesSchema([]).description).toBe("Files sent as multipart/form-data, at most 25 MiB in all.");
  expect(named.type).toBe("array");
  expect((named.items as Record<string, unknown>).required).toEqual(["field", "filename", "content_base64"]);
  expect(JSON.stringify(named)).toBe(sortedJson(named));
});

test("numbers that write their own JSON stay as they are", () => {
  // As `serde_json::to_value` hands them over: floats keep their `.0`, big integers stay exact.
  const doc = parseJson(
    '{"paths":{"/a":{"get":{"operationId":"a.get","parameters":[{"name":"n","in":"query",' +
      '"schema":{"type":"number","default":1.0,"maximum":18446744073709551615}}]}}}}',
  );
  const [found] = operations(doc);
  expect(JSON.stringify(found?.inputSchema())).toBe(
    '{"properties":{"n":{"default":1.0,"maximum":18446744073709551615,"type":"number"}},"type":"object"}',
  );
  expect(found?.request({ n: f64(2) }).uri).toBe("/a?n=2.0");
  expect(found?.request({ n: JSON.rawJSON("18446744073709551615") }).uri).toBe("/a?n=18446744073709551615");
  expect(found?.request({ n: 18446744073709551615n }).uri).toBe("/a?n=18446744073709551615");
  expect(found?.request({ n: [18446744073709551615n, JSON.rawJSON("-9223372036854775809")] }).uri).toBe(
    `/a?n=${encodeURIComponent("[18446744073709551615,-9223372036854775809]")}`,
  );
  expect(found?.request({ n: [f64(0.5), { b: 1, a: true }] }).uri).toBe(
    `/a?n=${encodeURIComponent('[0.5,{"a":true,"b":1}]')}`,
  );
});
