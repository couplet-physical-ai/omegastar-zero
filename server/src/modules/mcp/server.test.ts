//! The catalog and raw request bodies from v0.2.5 have test coverage.
//! Tests also check the v0.2.5 golden tool list and rmcp's streamable HTTP answers.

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

const { annotations, Cache, INSTRUCTIONS, initializeText, Mcp, rawBody, refresh, toolText } = await import(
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

// Transport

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

  test("plain answers reach the client without a content type, as rmcp's did", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => endpoint().handle(request) });
    try {
      const url = `http://127.0.0.1:${server.port}/mcp`;
      const refused = await fetch(url, { method: "GET", headers: { ...HEADERS, host: "localhost" } });
      expect([refused.status, refused.headers.get("content-type"), await refused.text()]).toEqual([405, null, "Method Not Allowed"]);
      const typed = await fetch(url, { method: "POST", headers: { ...HEADERS, host: "localhost", "content-type": "text/plain" }, body: "x" });
      expect([typed.status, typed.headers.get("content-type")]).toEqual([415, null]);
    } finally {
      server.stop(true);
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
    expect((await post(rpcBody("ping"), { accept: "Application/JSON;q=0.5, text/event-stream" })).status).toBe(200);
    expect((await post(rpcBody("ping"), { accept: "*/*" })).status).toBe(406);
    expect((await post(rpcBody("ping"), { accept: 'application/json;x="a,b";q=0.001, text/event-stream;Q=1' })).status).toBe(200);
    // A weight that is not an RFC 9110 qvalue is ignored, so its type still counts, as in rmcp.
    for (const weight of ["bad", "-1", "0x", "0.0000", '"0"', "", ".5", "0.1.2"]) {
      expect((await post(rpcBody("ping"), { accept: `Application/JSON;q=0.5, text/event-stream;q=${weight}` })).status).toBe(200);
    }
    for (const weight of ["0", "0.", "0.000", " 0 "]) {
      expect((await post(rpcBody("ping"), { accept: `application/json, text/event-stream; Q = ${weight}` })).status).toBe(406);
    }
    expect((await post(rpcBody("ping"), { accept: 'application/json;x, text/event-stream;p="a;q=0;b"' })).status).toBe(200);
    expect((await post(rpcBody("ping"), { accept: 'application/json, text/event-stream;p="a\\";q=0;x="' })).status).toBe(200);
    expect((await post(rpcBody("ping"), { accept: 'application/json, text/event-stream;p="a";q=0;x="' })).status).toBe(406);
    expect(await post("", { "content-type": "text/plain" })).toMatchObject({
      status: 415,
      text: "Unsupported Media Type: Content-Type must be application/json",
    });
    expect((await post(rpcBody("ping"), { "content-type": "application/json; charset=utf-8" })).status).toBe(200);
    expect((await post(rpcBody("ping"), { "content-type": " Application/JSON ;x=1" })).status).toBe(200);
    expect((await post(rpcBody("ping"), { "content-type": "application/json+x" })).status).toBe(415);
  });

  test("bodies over 4 MiB are refused", async () => {
    const big = await post(new Uint8Array(4 * 1024 * 1024 + 1).fill(0x20));
    expect(big).toMatchObject({ status: 413, text: "Payload Too Large: request body exceeds 4194304 bytes" });
  });

  test("bad JSON is a parse error and other JSON an invalid request", async () => {
    const parse = await post("{");
    expect(parse.status).toBe(400);
    expect(parse.headers.get("content-type")).toBe("application/json");
    const error = (JSON.parse(parse.text) as Json).error;
    expect(Object.keys(JSON.parse(parse.text) as Json)).toEqual(["jsonrpc", "error"]);
    expect(error.code).toBe(-32700);
    expect(error.message).toStartWith("Parse error: ");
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

  test("an error response needs an i32 code: floats and big integers are not one", async () => {
    const refused = '{"jsonrpc":"2.0","error":{"code":-32600,"message":"stateless server does not accept JSON-RPC responses"}}';
    const unrecognized = '{"jsonrpc":"2.0","error":{"code":-32600,"message":"Invalid request: unrecognized JSON-RPC message"}}';
    const cases: [string, string][] = [
      ["-32600", refused],
      ["-2147483648", refused],
      ["2147483647", refused],
      ["2147483648", unrecognized],
      ["-32600.0", unrecognized],
      ["1e2", unrecognized],
      ["1.5", unrecognized],
      ["18446744073709551616", unrecognized],
      ["-9223372036854775809", unrecognized],
      ['"1"', unrecognized],
    ];
    for (const [code, expected] of cases) {
      const answer = await post(`{"jsonrpc":"2.0","error":{"code":${code},"message":"m"}}`);
      expect([code, answer.status, answer.text]).toEqual([code, 400, expected]);
    }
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
    // A missing or mistyped field is -32602 with a detail naming the field.
    for (const params of [{ arguments: {} }, { name: 5 }, { name: "x", arguments: [] }, { name: "x", requestState: 1.5 }]) {
      const refused = JSON.parse((await post(rpcBody("tools/call", params))).text) as Json;
      expect([refused.error.code, refused.error.message]).toEqual([-32602, "invalid parameters for tools/call"]);
      expect(typeof refused.error.data.detail).toBe("string");
    }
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

/// The JSON-RPC error code of a POST of `body`, with its status.
async function rpcCode(body: string | Uint8Array): Promise<[number, number | null]> {
  const reply = await post(body);
  const parsed = JSON.parse(reply.text) as Json;
  return [reply.status, parsed.error?.code ?? null];
}

describe("JSON syntax", () => {
  test("valid JSON reads and is then checked as JSON-RPC", async () => {
    for (const text of ['{"a":[1,-2.5e3,true,false,null,"\\u00e9\\ud83d\\ude00"]}', " 0 ", '"x"']) {
      expect(await rpcCode(text)).toEqual([400, -32600]);
    }
  });

  test("text serde_json refuses is a parse error", async () => {
    const refused = [
      "",
      "{",
      '{"a" 1}',
      '{"a":1,}',
      "[1 2]",
      "[1,]",
      "{1:2}",
      "nul",
      "nulx",
      "01",
      "1.",
      "1e400",
      '"\\x"',
      '"\\ud800"',
      '"\\udc00"',
      '"a\nb"',
      "{}\n x",
      "[".repeat(128),
      "\uFEFF{}",
    ];
    for (const text of refused) {
      expect(await rpcCode(text)).toEqual([400, -32700]);
    }
    expect(await rpcCode(new Uint8Array([0x22, 0xff, 0x22]))).toEqual([400, -32700]);
  });
});

describe("headers", () => {
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const named = (name: string) =>
    post(rpcBody("tools/call", { name: "hi", _meta: meta }), {
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    });

  test("Mcp-Name takes plain text or canonical padded Base64 of UTF-8", async () => {
    for (const name of ["hi", "=?base64?aGk=?="]) {
      const reply = await named(name);
      expect((JSON.parse(reply.text) as Json).error).toEqual({ code: -32602, message: "unknown tool hi" });
    }
    for (const name of ["=?base64?aGl=?=", "=?base64?aGk?=", "=?base64?a Gk=?=", "=?base64?/w==?="]) {
      const reply = await named(name);
      expect(reply.status).toBe(400);
      expect((JSON.parse(reply.text) as Json).error).toEqual({ code: -32020, message: "Mcp-Name header is not valid Base64" });
    }
    const other = await named("=?base64?aGo=?=");
    expect((JSON.parse(other.text) as Json).error.code).toBe(-32020);
  });

  test("Host forms the URL parser reads pass; others are refused", async () => {
    for (const host of ["localhost", "EXAMPLE.com:443", "u@h", "a_b", "[fe80::1]:8443"]) {
      expect((await hostCheck(host))[0]).toBe(405);
    }
    // EDGE (URL parser): an IPv4 octet over 255, a port over 65535 or not numeric, an empty host.
    for (const host of ["a/b", "a?b", "a#b", "a\\b", "256.1.1.1", "h:70000", "h:abc", ":80", "[zz]"]) {
      expect((await hostCheck(host))[0]).toBe(400);
    }
  });
});

/// The text `api_request` answers for `method` and `path`, sent to an API with no routes.
async function call(path: string, method = "get"): Promise<string> {
  const result = await endpoint().callTool({ name: "api_request", arguments: { method, path } }, null);
  return "text" in result ? result.text : result.message;
}

describe("api_request targets", () => {
  test("targets http::Uri refuses are tool errors before any call", async () => {
    for (const path of ["/a b", "/a<b", "/a`b", "/a\x7fb", "/a?b c", '/a?b"c', "/a\nb"]) {
      expect(await call(path)).toBe("invalid uri character");
    }
    expect(await call(`/${"a".repeat(65_534)}`)).toBe("uri too long");
    expect(await call("bad")).toBe("`path` must start with /");
    expect(await call("/x", "GE T")).toBe("invalid HTTP method");
    // `to_ascii_uppercase` leaves non-ASCII letters alone, so they still fail the token check.
    for (const method of ["g\u0131t", "po\u017ft", "\u00dfet"]) expect(await call("/x", method)).toBe("invalid HTTP method");
  });

  test("targets http::Uri takes reach the API", async () => {
    for (const path of ['/a"b{c}|', "/a?b`c", "/a#b c", "/caf\u00e9", "/"]) {
      expect(await call(path)).toStartWith("404");
    }
    expect(await call("/x", "patch")).toStartWith("404");
  });
});
