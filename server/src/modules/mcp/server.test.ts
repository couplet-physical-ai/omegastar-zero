//! The catalog, the raw request bodies (crates/omz-mcp/src/server.rs tests), the v0.2.5 golden tool list and
//! rmcp's streamable HTTP answers.

import { describe, expect, mock, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import { Hono } from "hono";

import { AppState, Config, emptyOpenApi, type OmzEnv, parseJson, setupAuthenticator, VERSION } from "../../core/index.ts";

if (!existsSync(new URL("../platform/index.ts", import.meta.url))) {
  mock.module("../platform/index.ts", () => ({
    dynamicOpenapi: () => Promise.reject(new Error("the platform module is not built")),
  }));
}
if (!existsSync(new URL("../services/index.ts", import.meta.url))) {
  mock.module("../services/index.ts", () => ({ openapi: () => Promise.resolve(emptyOpenApi()) }));
}

const { annotations, Cache, INSTRUCTIONS, initializeText, jsonError, Mcp, rawBody, refresh, toolText } = await import(
  "./server.ts"
);
const { operations, OpsError, Part } = await import("./ops.ts");

// oxlint-disable-next-line typescript/no-explicit-any
type Json = any;

function spec(ids: string[]): unknown {
  const paths: Record<string, unknown> = {};
  for (const id of ids) paths[`/${id}`] = { get: { operationId: id } };
  return { paths };
}

function names(catalog: { tools: { name: string }[] }): string[] {
  return catalog.tools.map((t) => t.name);
}

describe("catalog", () => {
  test("catalog is rebuilt only when the spec changes", () => {
    const cache = new Cache();
    const first = refresh(cache, spec(["a.list"]));
    expect(names(first)).toEqual(["whoami", "list_modules", "api_request", "a_list"]);
    expect(refresh(cache, spec(["a.list"]))).toBe(first);
    const second = refresh(cache, spec(["a.list", "b.get"]));
    expect(names(second)).toEqual(["whoami", "list_modules", "api_request", "a_list", "b_get"]);
    expect(second.ops.length).toBe(2);
  });

  test("fixed tools win over operations with the same name", () => {
    const catalog = refresh(new Cache(), spec(["whoami", "c.get"]));
    expect(names(catalog)).toEqual(["whoami", "list_modules", "api_request", "c_get"]);
    expect(catalog.tools[0]?.description.startsWith("Who you are")).toBe(true);
  });

  test("tools carry read-only, destructive and idempotent hints", () => {
    const doc = {
      paths: {
        "/a": {
          get: { operationId: "a.list" },
          post: { operationId: "a.create" },
          put: { operationId: "a.set" },
          delete: { operationId: "a.delete" },
        },
        "/a/check": { post: { operationId: "a.check", "x-omz-read-only": true } },
        "/a/reset": { post: { operationId: "a.reset", "x-omz-destructive": true } },
        "/a/odd": { get: { operationId: "a.odd", "x-omz-destructive": true, "x-omz-read-only": true } },
      },
    };
    const hints = operations(doc).map((op) => {
      const a = annotations(op);
      return [op.id, a.readOnlyHint, a.destructiveHint, a.idempotentHint];
    });
    expect(hints).toEqual([
      ["a.check", true, undefined, undefined],
      ["a.create", false, undefined, undefined],
      ["a.delete", false, true, true],
      ["a.list", true, undefined, undefined],
      ["a.odd", false, true, false],
      ["a.reset", false, true, false],
      ["a.set", false, undefined, true],
    ]);
    const catalog = refresh(new Cache(), doc);
    const tool = catalog.tools.find((t) => t.name === "a_delete");
    expect(tool?.annotations?.destructiveHint).toBe(true);
  });

  test("raw bodies are JSON or a form of files and text fields", () => {
    const file = [{ field: "f", filename: "a.txt", content_base64: "aGk=" }];
    const hi = Part.file("f", "a.txt", null, new TextEncoder().encode("hi"));
    expect(rawBody({ body: [1] })).toEqual({ kind: "Json", value: [1] });
    expect(rawBody({ body: null })).toBeNull();
    expect(rawBody({ files: file })).toEqual({ kind: "Form", parts: [hi] });
    expect(rawBody({ files: file, body: { title: "Notes", pinned: true } })).toEqual({
      kind: "Form",
      parts: [Part.text("pinned", "true"), Part.text("title", "Notes"), hi],
    });
    const invalid = (args: Record<string, unknown>) => {
      try {
        rawBody(args);
      } catch (error) {
        return error instanceof OpsError && error.detail.kind === "Invalid" ? error.detail.name : "other";
      }
      return "none";
    };
    expect(invalid({ files: file, body: "x" })).toBe("body");
    expect(invalid({ files: "x" })).toBe("files");
  });
});

/// The tools and the `initialize` answer of v0.2.5 for the same API description (tests/parity/golden).
describe("v0.2.5 golden", () => {
  const golden = JSON.parse(readFileSync(new URL("./testdata/mcp-tools.json", import.meta.url), "utf8")) as Json;
  const doc = parseJson(readFileSync(new URL("./testdata/openapi.json", import.meta.url), "utf8"));

  test("tools/list serves the same tools in the same order", () => {
    const catalog = refresh(new Cache(), doc);
    const served = JSON.parse(catalog.toolsText) as Json[];
    expect(served.map((t) => t.name)).toEqual(golden.served_order);
    const byName = served.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    expect(byName.length).toBe(golden.http.tools.length);
    for (const [i, tool] of byName.entries()) {
      expect(tool).toEqual(golden.http.tools[i]);
    }
    for (const tool of catalog.tools) {
      expect(Object.keys(JSON.parse(toolText(tool)))).toEqual(["name", "description", "inputSchema", "annotations"].slice(0, tool.annotations === undefined ? 3 : 4));
    }
  });

  test("initialize answers the same, but for the version", () => {
    const answer = JSON.parse(initializeText("2025-06-18")) as Json;
    expect(answer.serverInfo.version).toBe(VERSION);
    expect({ ...answer, serverInfo: { ...answer.serverInfo, version: "<version>" } }).toEqual(golden.http.initialize);
    expect(Object.keys(answer)).toEqual(["protocolVersion", "capabilities", "serverInfo", "instructions"]);
    expect(answer.instructions).toBe(INSTRUCTIONS);
  });
});

// --- the transport ---

function endpoint(): InstanceType<typeof Mcp> {
  const state = new AppState(Config.default(), [], setupAuthenticator);
  return new Mcp(state, new Hono<OmzEnv>(), new Cache());
}

const HEADERS = {
  host: "localhost",
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

async function post(
  body: string | Uint8Array,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; headers: Headers }> {
  const request = new Request("http://localhost/mcp", { method: "POST", headers: { ...HEADERS, ...headers }, body });
  const response = await endpoint().handle(request);
  return { status: response.status, text: await response.text(), headers: response.headers };
}

async function hostCheck(host: string | null): Promise<unknown[]> {
  const headers: Record<string, string> = { ...HEADERS };
  if (host === null) delete headers["host"];
  else headers["host"] = host;
  const response = await endpoint().handle(new Request("http://localhost/mcp", { method: "GET", headers }));
  return [response.status, response.headers.get("content-type"), await response.text()];
}

function rpcBody(method: string, params?: unknown, id: unknown = 1): string {
  return JSON.stringify(params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params });
}

const INIT = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } };

describe("streamable HTTP, stateless JSON", () => {
  test("only POST is allowed", async () => {
    for (const method of ["GET", "DELETE", "PUT", "PATCH"]) {
      const response = await endpoint().handle(new Request("http://localhost/mcp", { method, headers: HEADERS }));
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(response.headers.get("content-type")).toBeNull();
      expect(await response.text()).toBe("Method Not Allowed");
    }
  });

  test("the Host header must be an authority", async () => {
    expect(await hostCheck(null)).toEqual([400, "text/plain; charset=utf-8", "Bad Request: missing Host header"]);
    expect(await hostCheck("a b")).toEqual([400, "text/plain; charset=utf-8", "Bad Request: Invalid Host header"]);
    expect(await hostCheck("a:1:2")).toEqual([400, "text/plain; charset=utf-8", "Bad Request: Invalid Host header"]);
    expect(await hostCheck("[::1]:80")).toEqual([405, null, "Method Not Allowed"]);
    expect(await hostCheck("203.0.113.7:7443")).toEqual([405, null, "Method Not Allowed"]);
  });

  test("Accept and Content-Type are checked before the body", async () => {
    expect(await post("", { accept: "application/json" })).toMatchObject({
      status: 406,
      text: "Not Acceptable: Client must accept both application/json and text/event-stream",
    });
    expect((await post("", { accept: "application/json, text/event-stream;q=0" })).status).toBe(406);
    expect((await post(rpcBody("ping"), { accept: "Application/JSON;q=0.5, text/event-stream;q=bad" })).status).toBe(200);
    expect(await post("", { "content-type": "text/plain" })).toMatchObject({
      status: 415,
      text: "Unsupported Media Type: Content-Type must be application/json",
    });
    expect((await post(rpcBody("ping"), { "content-type": "application/json; charset=utf-8" })).status).toBe(200);
  });

  test("bodies over 4 MiB are refused", async () => {
    const big = await post(new Uint8Array(4 * 1024 * 1024 + 1).fill(0x20));
    expect(big).toMatchObject({ status: 413, text: "Payload Too Large: request body exceeds 4194304 bytes" });
  });

  test("bad JSON is a parse error and other JSON an invalid request", async () => {
    const parse = await post("{");
    expect(parse.status).toBe(400);
    expect(parse.headers.get("content-type")).toBe("application/json");
    expect(parse.text).toBe(
      '{"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error: EOF while parsing an object at line 1 column 1"}}',
    );
    const invalid = await post('{"jsonrpc":"2.0","id":7,"method":5}');
    expect(invalid.status).toBe(400);
    expect(invalid.text).toBe(
      '{"jsonrpc":"2.0","id":7,"error":{"code":-32600,"message":"Invalid request: unrecognized JSON-RPC message"}}',
    );
    expect((await post("[1]")).text).toBe(
      '{"jsonrpc":"2.0","error":{"code":-32600,"message":"Invalid request: unrecognized JSON-RPC message"}}',
    );
  });

  test("notifications are accepted and responses refused", async () => {
    const note = await post('{"jsonrpc":"2.0","method":"notifications/initialized"}');
    expect(note.status).toBe(202);
    expect(note.text).toBe("");
    const response = await post('{"jsonrpc":"2.0","id":1,"result":{}}');
    expect(response.status).toBe(400);
    expect(response.text).toBe(
      '{"jsonrpc":"2.0","error":{"code":-32600,"message":"stateless server does not accept JSON-RPC responses"}}',
    );
  });

  test("initialize negotiates the version as rmcp does", async () => {
    const init = async (version: string) => {
      const reply = await post(rpcBody("initialize", { ...INIT, protocolVersion: version }));
      expect(reply.status).toBe(200);
      return (JSON.parse(reply.text) as Json).result.protocolVersion as string;
    };
    expect(await init("2025-06-18")).toBe("2025-06-18");
    expect(await init("2024-11-05")).toBe("2024-11-05");
    expect(await init("2026-07-28")).toBe("2025-11-25");
    expect(await init("1999-01-01")).toBe("2025-11-25");
    const reply = await post(rpcBody("initialize", INIT, "a"));
    expect(reply.text).toBe(`{"jsonrpc":"2.0","id":"a","result":${initializeText("2025-06-18")}}`);
  });

  test("the version header is checked", async () => {
    const mismatch = await post(rpcBody("initialize", INIT), { "mcp-protocol-version": "2025-03-26" });
    expect(mismatch.status).toBe(400);
    expect(mismatch.text).toBe(
      '{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"Invalid Request: MCP-Protocol-Version header (2025-03-26) does not match initialize params.protocolVersion (2025-06-18)"}}',
    );
    const unknown = await post(rpcBody("ping"), { "mcp-protocol-version": "2030-01-01" });
    expect(unknown).toMatchObject({ status: 400, text: "Bad Request: Unsupported MCP-Protocol-Version: 2030-01-01" });
    const noMeta = await post(rpcBody("ping"), { "mcp-protocol-version": "2026-07-28", "mcp-method": "ping" });
    expect(noMeta.status).toBe(400);
    expect((JSON.parse(noMeta.text) as Json).error).toEqual({
      code: -32602,
      message:
        "Invalid params: request _meta is missing or has malformed required fields: io.modelcontextprotocol/protocolVersion, io.modelcontextprotocol/clientCapabilities",
    });
  });

  test("ping, unknown methods and bad tools/call params", async () => {
    expect((await post(rpcBody("ping"))).text).toBe('{"jsonrpc":"2.0","id":1,"result":{}}');
    const unknown = await post(rpcBody("prompts/list", {}));
    expect(unknown.status).toBe(200);
    expect(unknown.text).toBe('{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"prompts/list"}}');
    const nulled = await post(rpcBody("tools/call", { name: "x", arguments: null }));
    expect(nulled.text).toBe(
      '{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"invalid parameters for tools/call","data":{"detail":"null value not allowed for field `arguments`"}}}',
    );
    const nameless = await post(rpcBody("tools/call", { arguments: {} }));
    expect((JSON.parse(nameless.text) as Json).error.data).toEqual({ detail: "missing field `name`" });
    const typed = await post(rpcBody("tools/call", { name: 5 }));
    expect((JSON.parse(typed.text) as Json).error.data).toEqual({
      detail: "invalid type: integer `5`, expected a string",
    });
    const missing = await post(rpcBody("tools/call"));
    expect((JSON.parse(missing.text) as Json).error.data).toEqual({ detail: "missing params object for tools/call" });
  });

  test("tools/list over a header-less request is the legacy shape", async () => {
    const list = await post(rpcBody("tools/list", {}));
    expect(list.status).toBe(200);
    const result = (JSON.parse(list.text) as Json).result;
    expect(Object.keys(result)).toEqual(["tools"]);
    expect(result.tools.map((t: Json) => t.name)).toEqual(["whoami", "list_modules", "api_request"]);
  });

  test("2026-07-28 requests carry _meta and get its result shape", async () => {
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const headers = { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" };
    const list = await post(rpcBody("tools/list", { _meta: meta }), headers);
    expect(list.status).toBe(200);
    expect(Object.keys((JSON.parse(list.text) as Json).result)).toEqual(["resultType", "ttlMs", "cacheScope", "tools"]);
    const ping = await post(rpcBody("ping", { _meta: meta }), { ...headers, "mcp-method": "ping" });
    expect(ping.status).toBe(404);
    expect(ping.text).toBe('{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"ping"}}');
    const wrongMethod = await post(rpcBody("tools/list", { _meta: meta }), { ...headers, "mcp-method": "ping" });
    expect(wrongMethod.status).toBe(400);
    expect((JSON.parse(wrongMethod.text) as Json).error).toEqual({
      code: -32020,
      message: "Mcp-Method header `ping` does not match body method `tools/list`",
    });
    const discover = await post(rpcBody("server/discover", { _meta: meta }), { ...headers, "mcp-method": "server/discover" });
    expect(JSON.parse(discover.text)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        resultType: "complete",
        supportedVersions: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"],
        capabilities: { tools: { listChanged: true } },
        instructions: INSTRUCTIONS,
        ttlMs: 0,
        cacheScope: "private",
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "omegastar-zero", version: VERSION } },
      },
    });
    const unsupported = await post(
      rpcBody("tools/list", { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "2030-01-01" } }),
      { "mcp-protocol-version": "2030-01-01", "mcp-method": "tools/list" },
    );
    expect(unsupported.status).toBe(400);
    expect((JSON.parse(unsupported.text) as Json).error.code).toBe(-32022);
  });
});

function syntaxError(text: string): string | null {
  return jsonError(new TextEncoder().encode(text));
}

describe("serde_json syntax errors", () => {
  test("valid JSON reads", () => {
    for (const text of ['{"a":[1,-2.5e3,true,false,null,"\\u00e9\\ud83d\\ude00"]}', " 0 ", '"x"']) {
      expect(syntaxError(text)).toBeNull();
    }
  });

  test("errors name serde_json's code and position", () => {
    expect(syntaxError("")).toBe("EOF while parsing a value at line 1 column 0");
    expect(syntaxError("{")).toBe("EOF while parsing an object at line 1 column 1");
    expect(syntaxError('{"a" 1}')).toBe("expected `:` at line 1 column 6");
    expect(syntaxError('{"a":1,}')).toBe("trailing comma at line 1 column 8");
    expect(syntaxError("[1 2]")).toBe("expected `,` or `]` at line 1 column 4");
    expect(syntaxError("[1,]")).toBe("trailing comma at line 1 column 4");
    expect(syntaxError("{1:2}")).toBe("key must be a string at line 1 column 2");
    expect(syntaxError("nul")).toBe("EOF while parsing a value at line 1 column 3");
    expect(syntaxError("nulx")).toBe("expected ident at line 1 column 4");
    expect(syntaxError("01")).toBe("invalid number at line 1 column 2");
    expect(syntaxError("1.")).toBe("EOF while parsing a value at line 1 column 2");
    expect(syntaxError("1e400")).toBe("number out of range at line 1 column 5");
    expect(syntaxError('"\\x"')).toBe("invalid escape at line 1 column 3");
    expect(syntaxError('"\\ud800"')).toBe("unexpected end of hex escape at line 1 column 8");
    expect(syntaxError('"\\udc00"')).toBe("lone leading surrogate in hex escape at line 1 column 7");
    expect(syntaxError('"a\nb"')).toBe("control character (\\u0000-\\u001F) found while parsing a string at line 2 column 0");
    expect(syntaxError("{}\n x")).toBe("trailing characters at line 2 column 2");
    expect(syntaxError("[".repeat(128))).toBe("recursion limit exceeded at line 1 column 128");
    expect(jsonError(new Uint8Array([0x22, 0xff, 0x22]))).toBe("invalid unicode code point at line 1 column 2");
  });
});
