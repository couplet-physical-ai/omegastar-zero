//! MCP through the whole server router (crates/omz-server/tests/mcp.rs).

import { describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";

import { Hono } from "hono";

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
  OmzError,
  type OmzEnv,
  type OpenApi,
  setupAuthenticator,
  VERSION,
} from "../core/index.ts";

// Sibling modules other threads write; stubbed only while their files are missing.
const missing = (path: string): boolean => !existsSync(new URL(path, import.meta.url));
if (missing("../lib/update/index.ts")) {
  mock.module("../lib/update/index.ts", () => ({ CURRENT: VERSION, VERSION_HEADER: "x-omz-version" }));
}
const EXTRA: Record<string, Record<string, unknown>> = {
  identity: {
    authenticator: () => setupAuthenticator,
    membership: () => () => Promise.resolve({ email: "", groups: [] }),
  },
  platform: { dynamicOpenapi: () => Promise.reject(new Error("the platform module is not built")) },
  services: {
    proxy: () => Promise.resolve(OmzError.notFound("route").toResponse()),
    modules: () => Promise.resolve([]),
    isService: () => Promise.resolve(false),
    setState: () => Promise.reject(OmzError.notFound("module")),
    openapi: () => Promise.resolve(emptyOpenApi()),
  },
  setup: { localAdmin: { actor: () => undefined, rotate: () => {} } },
};
const MODULES = ["setup", "identity", "platform", "people", "connections", "vault", "chat", "docs", "erp", "sign"];
for (const id of [...MODULES, "meet", "tasks", "notify", "mentions", "services", "proxmox", "ui"]) {
  const path = `../modules/${id}/index.ts`;
  if (missing(path)) {
    const spec = (): ModuleSpec => ({
      id,
      name: id,
      defaultEnabled: true,
      migrations: null,
      routes: () => new Hono<OmzEnv>(),
      openapi: emptyOpenApi,
    });
    mock.module(path, () => ({ spec, ...EXTRA[id] }));
  }
}
if (missing("./serve.ts")) {
  mock.module("./serve.ts", () => ({ serve: () => {}, serveCommand: () => {}, ServeError: class extends Error {} }));
}

// Imported after the stubs above are in place.
const { router } = await import("./router.ts");
const mcp = await import("../modules/mcp/index.ts");

// oxlint-disable-next-line typescript/no-explicit-any
type Json = any;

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

function offApi(): OpenApi {
  return {
    openapi: "3.1.0",
    info: { title: "", version: "" },
    paths: {
      "/api/v1/off/ping": {
        get: {
          tags: ["off"],
          summary: "Hidden while its module is disabled",
          operationId: "off.ping",
          responses: { "200": { description: "pong" } },
        },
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
    if (item.name === "") throw OmzError.badRequest("empty_name", "name is empty");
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

function makeApp(): Hono<OmzEnv> {
  return router(new AppState(Config.default(), specs(), keyAuthenticator));
}

async function rpc(app: Hono<OmzEnv>, auth: string | null, method: string, params: unknown): Promise<[number, Json]> {
  const headers: Record<string, string> = {
    host: "203.0.113.7:7443",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  if (auth !== null) headers["authorization"] = auth;
  const response = await app.request("/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  for (const candidate of [...text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)), text]) {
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

describe("mcp through the server router", () => {
  test("openapi.json merges enabled modules only", async () => {
    const response = await makeApp().request("/api/openapi.json");
    expect(response.status).toBe(200);
    const spec = (await response.json()) as Json;
    expect(Object.keys(spec.paths).toSorted()).toEqual(["/api/v1/test/items", "/api/v1/test/items/{id}"]);
    expect(spec.info.title).toBe("Omegastar Zero");
    expect(typeof spec.components.schemas.NewItem).toBe("object");
  });

  test("mcp tools run through the server routes", async () => {
    const a = makeApp();
    const [status] = await rpc(a, null, "tools/list", {});
    expect(status).toBe(401);
    const got = await callTool(a, "test_get", { id: "7" });
    expect(got.structuredContent).toEqual({ id: "7", verbose: null, actor: "api_key" });
    const modules = await callTool(a, "list_modules", {});
    expect(modules.structuredContent.items[1]).toEqual({ id: "off", name: "Off", enabled: false, kind: "built_in" });
    const off = await callTool(a, "api_request", { method: "GET", path: "/api/v1/off/ping" });
    expect(off.structuredContent.error.code).toBe("module_disabled");
  });

  test("the built-in modules describe themselves and become tools", async () => {
    if (missing("../modules/people/index.ts")) {
      process.stderr.write("skipped: the people module is not ported yet\n");
      return;
    }
    const { all } = await import("./modules.ts");
    const a = router(new AppState(Config.default(), all(), keyAuthenticator));
    const response = await a.request("/api/openapi.json");
    expect(response.status).toBe(200);
    const spec = (await response.json()) as Json;
    expect(typeof spec.paths["/api/v1/people"].get).toBe("object");
    const [status, list] = await rpc(a, "Bearer omz_k_test", "tools/list", {});
    expect(status).toBe(200);
    expect((list.result.tools as Json[]).some((t) => t.name === "people_list")).toBe(true);
    expect(JSON.stringify(list).length).toBeLessThan(4 << 20);
  });
});
