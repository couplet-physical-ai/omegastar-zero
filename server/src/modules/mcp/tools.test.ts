//! The MCP tools against a stand-in for the server's router (crates/omz-mcp/tests/tools.rs).

import { describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";

import { Hono, type MiddlewareHandler } from "hono";

import {
  Actor,
  actorOf,
  AppState,
  type Authenticator,
  Config,
  emptyOpenApi,
  jsonResponse,
  type ModuleSpec,
  NIL_UUID,
  onError,
  OmzError,
  type OmzEnv,
  type OpenApi,
  setupAuthenticator,
} from "../../core/index.ts";

if (!existsSync(new URL("../platform/index.ts", import.meta.url))) {
  mock.module("../platform/index.ts", () => ({
    dynamicOpenapi: () => Promise.reject(new Error("the platform module is not built")),
  }));
}
if (!existsSync(new URL("../services/index.ts", import.meta.url))) {
  mock.module("../services/index.ts", () => ({ openapi: () => Promise.resolve(emptyOpenApi()) }));
}

const mcp = await import("./index.ts");

/// `TestApi::openapi()`: `test.get` and `test.create`, with the `NewItem` schema.
function testApi(): OpenApi {
  return {
    openapi: "3.1.0",
    info: { title: "", version: "" },
    paths: {
      "/api/v1/test/items": {
        post: {
          tags: ["test"],
          summary: "Create an item",
          description: "The name must not be empty.",
          operationId: "test.create",
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/NewItem" } } },
            required: true,
          },
          responses: { "201": { description: "Created" } },
        },
      },
      "/api/v1/test/items/{id}": {
        get: {
          tags: ["test"],
          summary: "Read one item",
          operationId: "test.get",
          parameters: [
            { name: "id", in: "path", description: "Item id", required: true, schema: { type: "string" } },
            { name: "verbose", in: "query", required: false, schema: { type: ["boolean", "null"] } },
          ],
          responses: { "200": { description: "The item" } },
        },
      },
    },
    components: {
      schemas: {
        NewItem: {
          type: "object",
          required: ["name"],
          properties: { name: { type: "string", description: "Name of the item" } },
        },
      },
    },
  };
}

/// `OffApi::openapi()`: hidden while its module is disabled.
function offApi(): OpenApi {
  return {
    openapi: "3.1.0",
    info: { title: "", version: "" },
    paths: {
      "/api/v1/off/ping": {
        get: { tags: ["off"], summary: "Hidden while its module is disabled", operationId: "off.ping", responses: { "200": { description: "pong" } } },
      },
    },
  };
}

function testRoutes(): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/test/items/:id", (c) => {
    const verbose = c.req.query("verbose");
    return jsonResponse({ id: c.req.param("id"), verbose: verbose === undefined ? null : verbose === "true", actor: actorOf(c).kind() });
  });
  app.post("/api/v1/test/items", async (c) => {
    const item = (await c.req.json()) as { name: string };
    if (item.name === "") {
      throw OmzError.badRequest("empty_name", "name is empty");
    }
    return jsonResponse({ name: item.name }, 201);
  });
  return app;
}

function specs(): ModuleSpec[] {
  return [
    { id: "test", name: "Test", defaultEnabled: true, migrations: null, routes: testRoutes, openapi: testApi },
    {
      id: "off",
      name: "Off",
      defaultEnabled: false,
      migrations: null,
      routes: () => new Hono<OmzEnv>().get("/api/v1/off/ping", (c) => c.text("pong")),
      openapi: offApi,
    },
    mcp.spec(),
  ];
}

const keyAuthenticator: Authenticator = (state, headers) => {
  if (headers.get("authorization") === "Bearer omz_k_test") {
    return Promise.resolve(Actor.apiKey({ key_id: NIL_UUID, owner: NIL_UUID, scopes: ["admin"] }));
  }
  return setupAuthenticator(state, headers);
};

function authenticate(state: AppState): MiddlewareHandler<OmzEnv> {
  return async (c, next) => {
    c.set("actor", await state.authenticator()(state, c.req.raw.headers));
    await next();
  };
}

/// A stand-in for the server's router: enabled modules, two registry routes and the auth layer.
function makeApp(): Hono<OmzEnv> {
  const state = new AppState(Config.default(), specs(), keyAuthenticator);
  const api = new Hono<OmzEnv>();
  api.onError(onError);
  api.use("*", authenticate(state));
  api.get("/api/modules", () => jsonResponse({ items: [{ id: "test" }], next_cursor: null }));
  api.get("/api/me", (c) => jsonResponse({ kind: actorOf(c).kind() }));
  for (const module of state.modules()) {
    if (module.isEnabled()) {
      api.route("/", module.spec.routes(state));
    }
  }
  api.notFound(() => OmzError.notFound("route").toResponse());
  const outer = new Hono<OmzEnv>();
  outer.onError(onError);
  outer.use("*", authenticate(state));
  outer.route("/", mcp.routes(state, api));
  return outer;
}

// oxlint-disable-next-line typescript/no-explicit-any
type Json = any;

async function rpc(app: Hono<OmzEnv>, auth: string | null, method: string, params: unknown): Promise<[number, Json]> {
  const headers: Record<string, string> = {
    host: "203.0.113.7:7443",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  if (auth !== null) headers["authorization"] = auth;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const response = await app.request("/mcp", { method: "POST", headers, body });
  const text = await response.text();
  const candidates = [
    ...text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5)),
    text,
  ];
  for (const candidate of candidates) {
    try {
      return [response.status, JSON.parse(candidate.trim())];
    } catch {
      // the next one
    }
  }
  return [response.status, null];
}

async function callTool(app: Hono<OmzEnv>, name: string, args: unknown): Promise<Json> {
  const [status, reply] = await rpc(app, "Bearer omz_k_test", "tools/call", { name, arguments: args });
  expect(status, JSON.stringify(reply)).toBe(200);
  return reply.result;
}

describe("mcp tools", () => {
  test("openapi merges enabled modules only", async () => {
    const state = new AppState(Config.default(), specs(), keyAuthenticator);
    const spec = (await import("../../core/index.ts")).openapi.openApiValue(await mcp.openapi(state)) as Json;
    expect(Object.keys(spec.paths).toSorted()).toEqual(["/api/v1/test/items", "/api/v1/test/items/{id}"]);
    expect(spec.info.title).toBe("Omegastar Zero");
    expect(typeof spec.components.schemas.NewItem).toBe("object");
  });

  test("mcp needs credentials", async () => {
    const [status, body] = await rpc(makeApp(), null, "tools/list", {});
    expect(status).toBe(401);
    expect(body.error.code).toBe("unauthorized");
  });

  test("tools/list has the fixed tools and one per operation", async () => {
    const a = makeApp();
    const [status, init] = await rpc(a, "Bearer omz_k_test", "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    });
    expect(status, JSON.stringify(init)).toBe(200);
    expect(init.result.serverInfo.name).toBe("omegastar-zero");

    const [, list] = await rpc(a, "Bearer omz_k_test", "tools/list", {});
    const tools = list.result.tools as Json[];
    expect(tools.map((t) => t.name)).toEqual(["whoami", "list_modules", "api_request", "test_create", "test_get"]);
    const get = tools[4];
    expect(get.description).toBe("Read one item\n\nGET /api/v1/test/items/{id}");
    expect(get.inputSchema.required).toEqual(["id"]);
    expect(get.inputSchema.properties.id.description).toBe("Item id");
    expect(get.annotations.readOnlyHint).toBe(true);
    const create = tools[3];
    expect(create.description).toBe("Create an item\n\nThe name must not be empty.\n\nPOST /api/v1/test/items");
    expect(create.inputSchema.required).toEqual(["body"]);
    expect(create.inputSchema.properties.body.properties.name.type).toBe("string");
  });

  test("tools/call runs the operation as the caller", async () => {
    const a = makeApp();
    const got = await callTool(a, "test_get", { id: "a b", verbose: true });
    expect(got.isError, JSON.stringify(got)).toBe(false);
    expect(got.structuredContent).toEqual({ id: "a b", verbose: true, actor: "api_key" });

    const created = await callTool(a, "test_create", { body: { name: "x" } });
    expect(created.structuredContent).toEqual({ name: "x" });

    const refused = await callTool(a, "test_create", { body: { name: "" } });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe("400 empty_name: name is empty\nHint: Check the request against the API reference.");
    expect(refused.structuredContent.error.code).toBe("empty_name");

    const missing = await callTool(a, "test_get", {});
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toBe("missing required argument `id`");
  });

  test("fixed tools reach the server routes", async () => {
    const a = makeApp();
    const modules = await callTool(a, "list_modules", {});
    expect(modules.structuredContent.items).toEqual([{ id: "test" }]);

    const raw = await callTool(a, "api_request", { method: "post", path: "/api/v1/test/items", body: { name: "y" } });
    expect(raw.structuredContent).toEqual({ name: "y" });

    const off = await callTool(a, "api_request", { method: "GET", path: "/api/v1/off/ping" });
    expect(off.isError).toBe(true);
    expect(off.content[0].text).toBe("404 not_found: route not found\nHint: Check the id or path.");

    const bad = await callTool(a, "api_request", { method: "GET", path: "api" });
    expect(bad.content[0].text).toBe("`path` must start with /");
    const incomplete = await callTool(a, "api_request", { path: "/x" });
    expect(incomplete.content[0].text).toBe("`method` and `path` are required");

    const me = await callTool(a, "whoami", {});
    expect(me.structuredContent).toEqual({ kind: "api_key" });
  });

  test("unknown tools are protocol errors", async () => {
    const [, reply] = await rpc(makeApp(), "Bearer omz_k_test", "tools/call", { name: "nope", arguments: {} });
    expect(reply.error.message).toBe("unknown tool nope");
  });
});
