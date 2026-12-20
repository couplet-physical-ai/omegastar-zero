import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Part, operations } from "../modules/mcp/index.ts";
import type { ApiRequest } from "../modules/mcp/index.ts";
import { build, cacheDir, cacheFile, data, find, parse, raw, usageOf } from "./dynamic.ts";
import type { Parsed } from "./dynamic.ts";
import { UsageError } from "./errors.ts";
import { JsonError, parseJson } from "./json.ts";

function args(text: string): string[] {
  return text.split(" ");
}

function spec(): unknown {
  return {
    paths: {
      "/api/v1/people": {
        get: {
          operationId: "people.list",
          parameters: [
            { name: "search", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer" } },
            { name: "include_inactive", in: "query", schema: { type: "boolean" } },
          ],
        },
      },
      "/api/v1/people/{id}/photo": {
        put: {
          operationId: "people.photo_upload",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        },
      },
      "/api/v1/x/tickets": {
        post: {
          operationId: "x.tickets.create",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object" } } },
          },
        },
      },
      "/api/v1/x/tickets/{id}": {
        get: {
          operationId: "x.tickets.get",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        },
      },
      "/api/v1/docs/pages/{id}/attachments": {
        post: {
          operationId: "docs.attachment_upload",
          summary: "Upload a page attachment",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  properties: {
                    file: { type: "string", format: "binary" },
                    pinned: { type: "boolean" },
                    note: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function caught(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected an error");
}

type Verdict = "accepted" | "rejected";

/** Whether `parseJson` takes a text; a refusal must be its `JsonError`. */
function verdictOf(text: string): Verdict {
  try {
    parseJson(text);
    return "accepted";
  } catch (error) {
    if (error instanceof JsonError) return "rejected";
    throw error;
  }
}

function get(uri: string): ApiRequest {
  return { method: "GET", uri, body: null };
}

function tempdir(): string {
  return mkdtempSync(join(tmpdir(), "omz-dynamic-"));
}

describe("dynamic", () => {
  test("parses words flags and switches", () => {
    const parsed = parse(args("people list --search ann --limit=5 --json --refresh --data @f.json"));
    const expected: Parsed = {
      words: args("people list"),
      flags: [
        ["search", "ann"],
        ["limit", "5"],
      ],
      data: "@f.json",
      output: "Json",
      refresh: "Now",
      help: false,
    };
    expect(parsed).toEqual(expected);
    expect(() => parse(args("people list --search"))).toThrow(UsageError);
    expect(caught(() => parse(args("people list --search"))).message).toBe("--search needs a value");
    expect(parse(args("people list --help")).help).toBe(true);
    const short = parse(args("people -h"));
    expect(short.help).toBe(true);
    expect(short.words).toEqual(args("people"));
  });

  test("every --flag takes the next word whatever it looks like", () => {
    const plain: Parsed = { words: [], flags: [], refresh: "WhenStale", help: false };
    expect(parse(["--name", "-5", "--q", "--x", "--t", "-h"])).toEqual({
      ...plain,
      flags: [
        ["name", "-5"],
        ["q", "--x"],
        ["t", "-h"],
      ],
    });
    expect(parse(["--a", "--", "--json", "--b", "--data", "--c=d", "--help"])).toEqual({
      ...plain,
      flags: [
        ["a", "--"],
        ["b", "--data"],
        ["c", "d"],
      ],
      output: "Json",
      help: true,
    });
    expect(parse(["--a=b=c", "--=x", "--e=", "--json=1", "--data=@f", "--help=no", "---x", "y"])).toEqual({
      ...plain,
      flags: [
        ["a", "b=c"],
        ["", "x"],
        ["e", ""],
        ["json", "1"],
        ["help", "no"],
        ["-x", "y"],
      ],
      data: "@f",
    });
    expect(parse(["a", "--", "b", "c", "--", "--", "--d", "e"])).toEqual({
      ...plain,
      words: ["a", "c"],
      flags: [
        ["", "b"],
        ["", "--"],
        ["d", "e"],
      ],
    });
    expect(parse(["x", "--k", "1", "y", "--k", "2", "--k=3", "--data", "a", "--data", "b"])).toEqual({
      ...plain,
      words: ["x", "y"],
      flags: [
        ["k", "1"],
        ["k", "2"],
        ["k", "3"],
      ],
      data: "b",
    });
    expect(parse(["-hx", "-x", "-", "", "-5", "-h=1", "--refresh", "-h"])).toEqual({
      ...plain,
      words: ["-hx", "-x", "-", "", "-5", "-h=1"],
      flags: [],
      refresh: "Now",
      help: true,
    });
    expect(caught(() => parse(["a", "--"])).message).toBe("-- needs a value");
    expect(caught(() => parse(["--data"])).message).toBe("--data needs a value");
    expect(caught(() => parse(["--a", "b", "--c"])).message).toBe("--c needs a value");
  });

  test("usage names path parameters options and the body", () => {
    const ops = operations({
      paths: {
        "/api/v1/x/rooms/{id}/moves": {
          post: {
            operationId: "x.rooms.move",
            summary: "Move a room",
            parameters: [
              { name: "id", in: "path", required: true, schema: { type: "string" } },
              {
                name: "floor",
                in: "query",
                required: true,
                description: "Target floor",
                schema: { type: "integer" },
              },
              { name: "note", in: "query", schema: {} },
            ],
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object" } } },
            },
          },
        },
        "/api/v1/x/rooms": {
          get: {
            operationId: "x.rooms.list",
            summary: "List rooms",
            requestBody: { content: { "application/json": { schema: { type: "object" } } } },
          },
        },
      },
    });
    expect(usageOf(ops[1]!)).toBe(
      "x rooms move <id>\n  Move a room\n  POST /api/v1/x/rooms/{id}/moves\n  " +
        "--floor <integer> (required)  Target floor\n  --note <string>\n  " +
        "--data <json or @file> (required)  the request body",
    );
    expect(usageOf(ops[0]!)).toBe(
      "x rooms list\n  List rooms\n  GET /api/v1/x/rooms\n  --data <json or @file>  the request body",
    );
  });

  test("command words to requests", () => {
    const ops = operations(spec());
    const cases: [string, ApiRequest][] = [
      ["people list --search ann", get("/api/v1/people?search=ann")],
      [
        "people list --limit 5 --include-inactive true",
        get("/api/v1/people?limit=5&include_inactive=true"),
      ],
      ["people list --search 5", get("/api/v1/people?search=5")],
      ['people list --search "q"', get("/api/v1/people?search=%22q%22")],
      ['people list --limit "q"', get("/api/v1/people?limit=q")],
      ["x tickets get T-1", get("/api/v1/x/tickets/T-1")],
      ["x tickets get T-1 --data {}", get("/api/v1/x/tickets/T-1")],
      ["people photo-upload 7", { method: "PUT", uri: "/api/v1/people/7/photo", body: null }],
      [
        'x tickets create --data {"t":1}',
        { method: "POST", uri: "/api/v1/x/tickets", body: { kind: "Json", value: { t: 1 } } },
      ],
    ];
    for (const [line, expected] of cases) {
      const parsed = parse(args(line));
      const [op, used] = find(ops, parsed.words)!;
      const body = parsed.data === undefined ? undefined : data(parsed.data);
      const request = build(op, parsed.words.slice(used), parsed.flags, body);
      expect([line, request]).toEqual([line, expected]);
    }
  });

  test("usage mistakes are errors", () => {
    const ops = operations(spec());
    expect(find(ops, args("people nope"))).toBeUndefined();
    for (const line of ["people list --nope 1", "people list extra", "x tickets get", "x tickets create"]) {
      const parsed = parse(args(line));
      const [op, used] = find(ops, parsed.words)!;
      const error = caught(() => build(op, parsed.words.slice(used), parsed.flags, undefined));
      expect([line, error instanceof UsageError]).toEqual([line, true]);
    }
    const parsed = parse(args('x tickets get T-1 --data {"a":1}'));
    const [op, used] = find(ops, parsed.words)!;
    const body = parsed.data === undefined ? undefined : data(parsed.data);
    const error = caught(() => build(op, parsed.words.slice(used), parsed.flags, body));
    expect(error).toBeInstanceOf(UsageError);
    expect(error.message).toContain("takes no request body");
    expect(caught(() => data("{nope"))).toBeInstanceOf(UsageError);
  });

  test("data reads files after at", () => {
    const dir = tempdir();
    try {
      const path = join(dir, "body.json");
      writeFileSync(path, '{"a": [1]}');
      expect(data(`@${path}`)).toEqual({ a: [1] });
      expect(() => data("@/nonexistent/file.json")).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cache files are named after the host", () => {
    const cases: [string, string][] = [
      ["https://203.0.113.7:7443", "/c/openapi-203.0.113.7_7443.json"],
      ["https://work.example.com/", "/c/openapi-work.example.com.json"],
      ["http://[::1]:9", "/c/openapi-___1__9.json"],
    ];
    for (const [url, expected] of cases) {
      expect([url, cacheFile("/c", url)]).toEqual([url, expected]);
    }
  });

  test("uploads take files and text fields", () => {
    const dir = tempdir();
    try {
      const path = join(dir, "plan.pdf");
      writeFileSync(path, "%PDF");
      const ops = operations(spec());
      const [op, used] = find(ops, args("docs attachment-upload"))!;
      expect(used).toBe(2);
      const flags: [string, string][] = [
        ["file", `file=@${path}`],
        ["pinned", "true"],
        ["note", "5"],
      ];
      const request = build(op, args("P1"), flags, undefined);
      expect(request).toEqual({
        method: "POST",
        uri: "/api/v1/docs/pages/P1/attachments",
        body: {
          kind: "Form",
          parts: [
            Part.text("note", "5"),
            Part.text("pinned", "true"),
            Part.file("file", "plan.pdf", "application/pdf", new TextEncoder().encode("%PDF")),
          ],
        },
      });
      for (const bad of ["file", "file=plan.pdf", "file=@/nonexistent/x.png"]) {
        expect(() => build(op, args("P1"), [["file", bad]], undefined)).toThrow();
      }
      const missing = caught(() => build(op, args("P1"), [], undefined));
      expect(missing).toBeInstanceOf(UsageError);
      const [getOp] = find(ops, args("x tickets get"))!;
      const refused = caught(() => build(getOp, args("T-1"), [["file", `f=@${path}`]], undefined));
      expect(refused.message).toContain("--file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("usage names upload fields", () => {
    const ops = operations(spec());
    const [op] = find(ops, args("docs attachment-upload"))!;
    expect(usageOf(op)).toBe(
      "docs attachment upload <id>\n  Upload a page attachment\n  POST /api/v1/docs/pages/{id}/attachments\n  " +
        "--file file=@<path>  upload a file\n  --note <string>\n  --pinned <boolean>",
    );
  });

  test("api sends json or a form with files and fields", () => {
    const dir = tempdir();
    try {
      const path = join(dir, "logo.png");
      writeFileSync(path, "png");
      const json = raw("post", "/api/v1/x", '{"a":1}', [], []);
      expect(json.method).toBe("POST");
      expect(json.uri).toBe("/api/v1/x");
      expect(json.body).toEqual({ kind: "Json", value: { a: 1 } });
      expect(raw("GET", "/h", undefined, [], []).body).toBeNull();
      const form = raw("PUT", "/api/v1/people/1/photo", undefined, [`file=@${path}`], ["note=a=b"]);
      expect(form.method).toBe("PUT");
      expect(form.body).toEqual({
        kind: "Form",
        parts: [Part.text("note", "a=b"), Part.file("file", "logo.png", null, new TextEncoder().encode("png"))],
      });
      const bad = caught(() => raw("POST", "/x", undefined, [], ["novalue"]));
      expect(bad.message).toContain("--field takes <name>=<value>");
      expect(() => raw("POST", "/x", undefined, ["file"], [])).toThrow();
      expect(() => raw("POST", "/x", "{nope", [], [])).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // These cases extend the Rust tests.
  // The v0.2.5 binary checks which JSON texts `serde_json` accepts or refuses.
  // Invalid input reports `--data is not JSON: <message>`.
  // This test does not assert the parser's wording.
  test("json texts are accepted or refused as serde_json does", () => {
    const cases: [string, Verdict][] = [
      ["{nope", "rejected"],
      ["", "rejected"],
      ["[1,", "rejected"],
      ['{"a":1', "rejected"],
      ["1.", "rejected"],
      ["-", "rejected"],
      ["nul", "rejected"],
      ['"\\ud800"', "rejected"],
      ["[1 2]", "rejected"],
      ['{"a" 1}', "rejected"],
      ["1e400", "rejected"],
      ["00", "rejected"],
      ['{"a":1,}', "rejected"],
      ["[1,]", "rejected"],
      ['"ab', "rejected"],
      ["true x", "rejected"],
      ["[\n  1,\n  x]", "rejected"],
      ...SERDE_CASES,
    ];
    for (const [text, verdict] of cases) {
      expect([text, verdictOf(text)]).toEqual([text, verdict]);
      if (verdict === "rejected") {
        const error = caught(() => data(text));
        expect([text, error instanceof UsageError]).toEqual([text, true]);
        expect([text, error.message.startsWith("--data is not JSON: ")]).toEqual([text, true]);
      }
    }
    expect(data('{"a": [1]}')).toEqual({ a: [1] });
  });

  test("the cache lives under XDG_CACHE_HOME when absolute, else HOME", () => {
    expect(cacheDir({ XDG_CACHE_HOME: "/x", HOME: "/h" })).toBe("/x/omegastar-zero");
    expect(cacheDir({ XDG_CACHE_HOME: "rel", HOME: "/h" })).toBe("/h/.cache/omegastar-zero");
    expect(cacheDir({ XDG_CACHE_HOME: "", HOME: "/h/" })).toBe("/h/.cache/omegastar-zero");
    expect(cacheDir({})).toBeUndefined();
  });
});

/// More texts and whether the v0.2.5 binary takes each one.
const SERDE_CASES: [string, Verdict][] = [
  ["{", "rejected"],
  ["[", "rejected"],
  ["{\"a\"", "rejected"],
  ["{\"a\":", "rejected"],
  ["{\"a\":}", "rejected"],
  ["{,}", "rejected"],
  ["{\"a\":1 \"b\":2}", "rejected"],
  ["[1,,2]", "rejected"],
  ["[,1]", "rejected"],
  ["\"a\\x\"", "rejected"],
  ["\"\\u12\"", "rejected"],
  ["\"\\u12g4\"", "rejected"],
  ["\"\\udc00\"", "rejected"],
  ["\"\\ud800\\u0041\"", "rejected"],
  ["\"\\ud800\\n\"", "rejected"],
  ["\"\\ud800x\"", "rejected"],
  ["\"a\tb\"", "rejected"],
  ["\"a\nb\"", "rejected"],
  ["\"\\", "rejected"],
  ["tru", "rejected"],
  ["trux", "rejected"],
  ["nulx", "rejected"],
  ["falsy", "rejected"],
  ["01", "rejected"],
  ["-01", "rejected"],
  ["-a", "rejected"],
  ["1.e5", "rejected"],
  ["1.5e", "rejected"],
  ["1e+", "rejected"],
  ["1e-x", "rejected"],
  ["1ex", "rejected"],
  ["1e2147483648", "rejected"],
  ["0e2147483648", "accepted"],
  ["1e-2147483648", "accepted"],
  ["1.7976931348623157e308", "accepted"],
  ["1.7976931348623159e308", "rejected"],
  ["179769313486231580000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000.0", "accepted"],
  ["10000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000", "rejected"],
  ["0.00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001e400", "accepted"],
  ["1000000000000000000000000000000.5x", "rejected"],
  ["[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]", "accepted"],
  ["[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]", "rejected"],
  ["{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":{\"a\":", "rejected"],
  ["[]]", "rejected"],
  ["{}}", "rejected"],
  ["[1],", "rejected"],
  ["{\"a\":1},", "rejected"],
  [" \n\n  x", "rejected"],
  ["{\"a\":1\n,\n\"b\"\n:\n}", "rejected"],
  ["\"\u00e9\" x", "rejected"],
  ["\u00e9", "rejected"],
  ["[1,2,\r\n]", "rejected"],
  ["\u00a0", "rejected"],
  ["+1", "rejected"],
  [".5", "rejected"],
  ["NaN", "rejected"],
  ["[1 , ]", "rejected"],
  ["{\"a\":1 , }", "rejected"],
  ["{\"a\":1 ,\"b\"", "rejected"],
  ["[true false]", "rejected"],
  ["{\"\u00e9\":\u00e9}", "rejected"],
  ["\"\u0001\"", "rejected"],
  ["[\t1\t,\t2 x", "rejected"],
  ["{\"a\":[{\"b\":}]}", "rejected"],
  ["1 2", "rejected"],
];
