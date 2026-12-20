import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { z } from "zod";

import {
  Actor,
  actorOf,
  AppState,
  type Authenticator,
  Config,
  emptyOpenApi,
  jsonBody,
  type ModuleSpec,
  NIL_UUID,
  type OmzEnv,
  OmzError,
  pathParam,
  pathUuid,
  Secret,
  setupAuthenticator,
  uuidErrorText,
  VERSION,
} from "../core/index.ts";
import { KeptObjects, TempDb } from "../core/testing.ts";
import { HEAD_ANSWERS } from "./compose.ts";

// Sibling modules other threads write; stubbed only while their files are missing.
const missing = (path: string): boolean => !existsSync(new URL(path, import.meta.url));
const LOCAL_ADMIN_FILE = "local-admin.token";
if (missing("../lib/update/index.ts")) {
  mock.module("../lib/update/index.ts", () => ({ CURRENT: VERSION, VERSION_HEADER: "x-omz-version" }));
}
if (missing("../modules/mcp/index.ts")) {
  mock.module("../modules/mcp/index.ts", () => ({
    ID: "mcp",
    routes: () => new Hono(),
    openapi: () => Promise.resolve(emptyOpenApi()),
  }));
}
if (missing("../modules/identity/index.ts")) {
  mock.module("../modules/identity/index.ts", () => ({
    authenticator: () => setupAuthenticator,
    membership: () => () => Promise.resolve({ email: "", groups: [] }),
  }));
}
if (missing("../modules/services/index.ts")) {
  mock.module("../modules/services/index.ts", () => ({
    proxy: () => Promise.resolve(OmzError.notFound("route").toResponse()),
    modules: () => Promise.resolve([]),
    isService: () => Promise.resolve(false),
    setState: () => Promise.reject(OmzError.notFound("module")),
  }));
}
if (missing("../modules/setup/index.ts")) {
  // The local admin token as v0.2.5 checks it.
  const read = (dataDir: string): string => readFileSync(join(dataDir, LOCAL_ADMIN_FILE), "utf8").trim();
  mock.module("../modules/setup/index.ts", () => ({
    localAdmin: {
      rotate: (dataDir: string) =>
        writeFileSync(join(dataDir, LOCAL_ADMIN_FILE), Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"), {
          mode: 0o600,
        }),
      read,
      actor: (dataDir: string, headers: Headers, peer: { address: string } | undefined) => {
        const value = headers.get("authorization");
        if (value === null || !value.startsWith("Local ")) return undefined;
        const loopback = peer !== undefined && (peer.address.startsWith("127.") || peer.address === "::1");
        let expected = "";
        try {
          expected = read(dataDir);
        } catch {
          expected = "";
        }
        if (loopback && expected !== "" && expected === value.slice("Local ".length).trim()) return Actor.localRoot();
        throw OmzError.unauthorized();
      },
    },
  }));
}
if (missing("./serve.ts")) {
  mock.module("./serve.ts", () => ({ serve: () => {}, serveCommand: () => {}, ServeError: class extends Error {} }));
}

const { boot, router } = await import("./router.ts");
const { probeEarly } = await import("./api.ts");
const { all } = await import("./modules.ts");
const { localAdmin } = await import("../modules/setup/index.ts");

const Named = z.object({ name: z.string() });

function routes(): Hono<OmzEnv> {
  const testing = new Hono<OmzEnv>();
  testing.get("/api/v1/test/ping", (c) => c.text("pong"));
  testing.post("/api/v1/test/named", async (c) => {
    await jsonBody(c, Named);
    return c.text("ok");
  });
  testing.get("/api/v1/test/plain", (c) => c.text("Failed to deserialize the JSON body, says upstream", 404));
  testing.get("/api/v1/test/upstream", (c) => c.text("upstream says no", 400));
  testing.get("/api/v1/test/whoami", (c) => c.text(actorOf(c).kind()));
  // Registered before the static path on purpose: matchit picks the static one anyway.
  testing.get("/api/v1/test/items/:id", (c) => c.text(`item ${pathParam(c, "id")}`));
  testing.get("/api/v1/test/items/special", (c) => c.text("special"));
  testing.post("/api/v1/test/items/:id", () => new Response("posted"));
  testing.get("/api/v1/test/files/*", (c) => c.text("files"));
  return testing;
}

function offRoutes(): Hono<OmzEnv> {
  const off = new Hono<OmzEnv>();
  off.get("/api/v1/off/ping", (c) => c.text("pong"));
  return off;
}

function specs(): ModuleSpec[] {
  return [
    { id: "test", name: "Test", defaultEnabled: true, migrations: null, routes, openapi: emptyOpenApi },
    { id: "off", name: "Off", defaultEnabled: false, migrations: null, routes: offRoutes, openapi: emptyOpenApi },
  ];
}

const adminAuthenticator: Authenticator = (state, headers) => {
  if (headers.get("authorization") === "Bearer admin") {
    return Promise.resolve(Actor.user({ id: NIL_UUID, email: "admin@example.com", roles: ["admin"] }));
  }
  return setupAuthenticator(state, headers);
};

function appWith(config: Config, authenticator: Authenticator): Hono<OmzEnv> {
  return router(new AppState(config, specs(), authenticator));
}

function app(config: Config = Config.default()): Hono<OmzEnv> {
  return appWith(config, setupAuthenticator);
}

function configWith(change: (config: Config) => void): Config {
  const config = Config.default();
  change(config);
  return config;
}

async function call(target: Hono<OmzEnv>, method: string, uri: string, auth?: string): Promise<[number, string]> {
  const headers = new Headers();
  if (auth !== undefined) headers.set("authorization", auth);
  let body: string | undefined;
  if (uri.startsWith("/api/modules/")) {
    headers.set("content-type", "application/json");
    body = '{"enabled":true}';
  }
  const response = await target.request(uri, { method, headers, body });
  return [response.status, await response.text()];
}

async function getJson(target: Hono<OmzEnv>, uri: string): Promise<[number, unknown]> {
  const [status, body] = await call(target, "GET", uri);
  return [status, JSON.parse(body)];
}

async function send(target: Hono<OmzEnv>, uri: string, kind: string | undefined, body: string) {
  const headers: Record<string, string> = kind === undefined ? {} : { "content-type": kind };
  const response = await target.request(uri, { method: "POST", headers, body });
  return { status: response.status, kind: response.headers.get("content-type") ?? "", body: await response.text() };
}

const scratch: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omz-router-"));
  scratch.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/// Answers 200 for the Keycloak and Vaultwarden probes,
/// and `zulip` for Zulip's `/health` with `Host: localhost`. Another host gets 400, as from Zulip.
function servicesStub(zulip: number) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/kc/health/ready") return new Response("{}");
      if (path === "/vault/alive") return new Response('"now"');
      if (path === "/health") {
        return new Response(null, { status: request.headers.get("host") === "localhost" ? zulip : 400 });
      }
      return new Response(null, { status: 404 });
    },
  });
}

async function readyHealth(config: Config): Promise<Record<string, unknown>> {
  const state = new AppState(config, specs(), setupAuthenticator);
  state.setMode("ready");
  const [status, body] = await getJson(router(state), "/healthz");
  expect(status).toBe(200);
  return body as Record<string, unknown>;
}

function webDir(): string {
  const dir = tempDir();
  writeFileSync(join(dir, "index.html"), "<html>shell</html>");
  writeFileSync(join(dir, "app.js"), "boot()");
  return dir;
}

function layeredSpec(id: string, path: string): ModuleSpec {
  return {
    id,
    name: id,
    defaultEnabled: id === "open",
    migrations: null,
    routes: () => {
      const routesOfModule = new Hono<OmzEnv>();
      routesOfModule.use("*", async (c, next) => {
        await next();
        c.res.headers.set(`x-${id}`, "1");
      });
      routesOfModule.get(path, (c) => c.text(id));
      return routesOfModule;
    },
    openapi: emptyOpenApi,
  };
}

async function patchOff(headers: Record<string, string>, body: string) {
  const response = await app().request("/api/modules/off", { method: "PATCH", headers, body });
  return { status: response.status, body: (await response.json()) as { error: { code: string; message: string } } };
}

/// A service module row, as an install that failed at its deploy leaves it, switched off and listed.
async function serviceModulesSwitchLikeBuiltInOnes(state: AppState): Promise<void> {
  const id = `zz${crypto.randomUUID().replaceAll("-", "").slice(20)}`;
  const manifest = { id, name: "Probe", version: "1", runtime: { binary: "/nonexistent/probe" } };
  const sql = state.db().sql;
  await sql.unsafe(
    "INSERT INTO omz.services_modules (id, name, version, manifest, source, port, status) " +
      "VALUES ($1, 'Probe', '1', $2, '{\"kind\": \"inline\"}', " +
      "(SELECT COALESCE(max(port), 17000) + 1 FROM omz.services_modules), 'failed')",
    [id, sql.json(manifest as never) as never],
  );
  const [status, body] = await call(router(state), "PATCH", `/api/modules/${id}`, "Bearer admin");
  await sql.unsafe("DELETE FROM omz.services_modules WHERE id = $1", [id]);
  expect([status, JSON.parse(body)]).toEqual([200, { id, name: "Probe", enabled: true, kind: "service" }]);
  const [entry] = await sql.unsafe("SELECT action, data FROM omz.audit_log WHERE target = $1", [`module:${id}`]);
  const recorded = { kind: "service", outcome: "ok", version: "1" };
  expect([entry?.["action"], entry?.["data"]]).toEqual(["modules.enable", recorded]);
}

/// The generic ERP routes: comments and records of any doctype, and a catch-all.
function erpGeneric(target: Hono<OmzEnv>): void {
  target.get("/api/v1/erp/:doctype/:id/comments", (c) => c.text(`generic ${pathParam(c, "doctype")}`));
  target.get("/api/v1/erp/:doctype/:id", (c) => c.text("generic doc"));
  target.all("/api/v1/erp/*", () => new Response("erp rest"));
}

/// The approval routes: comments only by POST.
function erpSpecific(target: Hono<OmzEnv>): void {
  target.post("/api/v1/erp/approvals/:id/comments", (c) => c.text("approval comment"));
  target.get("/api/v1/erp/approvals/:id", (c) => c.text("approval"));
}

function erpModule(id: string, register: ((target: Hono<OmzEnv>) => void)[]): ModuleSpec {
  return {
    id,
    name: id,
    defaultEnabled: true,
    migrations: null,
    routes: () => {
      const target = new Hono<OmzEnv>();
      for (const add of register) add(target);
      return target;
    },
    openapi: emptyOpenApi,
  };
}

/// Page routes with UUID ids, as the docs module has them, and a handler that never answers.
function pageRoutes(): Hono<OmzEnv> {
  const pages = new Hono<OmzEnv>();
  pages.get("/api/v1/pages/:id/attachments", (c) => c.text(`attachments ${pathUuid(c, "id")}`));
  pages.get("/api/v1/pages/:id/comments", (c) => c.text(`comments ${pathUuid(c, "id")}`));
  pages.post("/api/v1/pages/:id/comments", (c) => c.text(`posted ${pathUuid(c, "id")}`));
  pages.get("/api/v1/pages/:id/raw", (c) => c.text(`raw [${c.req.param("id")}]`));
  pages.get("/api/v1/pages/hole/x", async (_c, next) => {
    await next();
  });
  return pages;
}

function pagesModule(): ModuleSpec {
  return { id: "pages", name: "Pages", defaultEnabled: true, migrations: null, routes: pageRoutes, openapi: emptyOpenApi };
}

/// A JSON answer as the empty-segment test compares it.
function jsonAnswer(status: number, body: unknown) {
  return { status, allow: null, kind: "application/json", body };
}

describe("router", () => {
  test("an empty segment matches a parameter as matchit did, and API paths never reach the web app", async () => {
    const bad = {
      error: {
        code: "bad_request",
        // The UUID library's own text follows (v0.2.5's `uuid` crate said `invalid length: found 0`).
        message: `Invalid URL: Cannot parse \`id\` with value \`\`: UUID parsing failed: ${uuidErrorText("") ?? ""}`,
        hint: "Check the request against the API reference.",
      },
    };
    const notFound = { error: { code: "not_found", message: "route not found", hint: "Check the id or path." } };
    for (const config of [Config.default(), configWith((c) => (c.webDir = webDir()))]) {
      const served = router(new AppState(config, [pagesModule()], setupAuthenticator));
      const ask = async (method: string, uri: string) => {
        const response = await served.request(uri, { method });
        const text = await response.text();
        const kind = response.headers.get("content-type");
        const body: unknown = kind === "application/json" ? JSON.parse(text) : text;
        return { status: response.status, allow: response.headers.get("allow"), kind, body };
      };
      const json = jsonAnswer;
      // v0.2.5 (axum 0.8.9, matchit 0.8.4) ran the handler with an empty `id`; its UUID parse answered 400.
      expect(await ask("GET", "/api/v1/pages//attachments")).toEqual(json(400, bad));
      expect(await ask("POST", "/api/v1/pages//comments")).toEqual(json(400, bad));
      const raw = await ask("GET", "/api/v1/pages//raw");
      expect([raw.status, raw.body]).toEqual([200, "raw []"]);
      // A method the route lacks is axum's empty 405, whatever the id.
      expect(await ask("POST", "/api/v1/pages//attachments")).toEqual({ status: 405, allow: "GET,HEAD", kind: null, body: "" });
      // Paths no route serves, an empty last segment, and a route whose handler gives no answer: the API's 404.
      for (const [method, uri] of [
        ["GET", "/api/v1/x"],
        ["POST", "/api/v1/x"],
        ["GET", "/api/v1/pages/"],
        ["POST", "/api/v1/pages//"],
        ["GET", "/api/v1/pages/hole/x"],
      ]) {
        expect([uri, await ask(method as string, uri as string)]).toEqual([uri, json(404, notFound)]);
      }
    }
    // `/api/` itself had no route in v0.2.5 either: the web app answers it.
    const web = router(new AppState(configWith((c) => (c.webDir = webDir())), [pagesModule()], setupAuthenticator));
    expect(await (await web.request("/api/")).text()).toBe("<html>shell</html>");
  });

  test("healthz reports version and mode", async () => {
    const response = await app().request("/healthz");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    // In setup mode `services` is absent, never null.
    expect(await response.text()).toBe(`{"ok":true,"version":"${VERSION}","mode":"setup"}`);
  });

  test("healthz says starting until every service answers", async () => {
    for (const [answer, mode, zulip] of [
      [502, "starting", "starting"],
      [200, "ready", "up"],
    ] as const) {
      const stub = servicesStub(answer);
      const base = `http://127.0.0.1:${stub.port}`;
      const config = configWith((c) => {
        c.keycloak.url = `${base}/kc`;
        c.runtime.keycloakHealthUrl = `${base}/kc/health/ready`;
        c.vault.url = `${base}/vault/`;
        c.zulip.url = base;
      });
      expect(await readyHealth(config)).toEqual({
        ok: true,
        version: VERSION,
        mode,
        services: { keycloak: "up", vaultwarden: "up", zulip },
      });
      await stub.stop(true);
    }
    const down = configWith((c) => {
      c.keycloak.url = "http://127.0.0.1:9/kc";
      c.runtime.keycloakHealthUrl = "http://127.0.0.1:9/kc/health/ready";
    });
    const body = await readyHealth(down);
    expect(body["mode"]).toBe("starting");
    expect(body["services"]).toEqual({ keycloak: "starting", vaultwarden: "up", zulip: "up" });
    const ready = await readyHealth(Config.default());
    expect(ready["mode"]).toBe("ready");
    // Out of setup mode `services` is always there, with keys in this order.
    const state = new AppState(Config.default(), specs(), setupAuthenticator);
    state.setMode("ready");
    expect(await (await router(state).request("/healthz")).text()).toBe(
      `{"ok":true,"version":"${VERSION}","mode":"ready","services":{"keycloak":"up","vaultwarden":"up","zulip":"up"}}`,
    );
  });

  test("healthz calls that come together share one round of probes, and a later call probes again", async () => {
    let probes = 0;
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        probes += 1;
        await Bun.sleep(50);
        const path = new URL(request.url).pathname;
        return new Response(null, { status: path === "/health" && request.headers.get("host") !== "localhost" ? 400 : 200 });
      },
    });
    try {
      const base = `http://127.0.0.1:${stub.port}`;
      const config = configWith((c) => {
        c.keycloak.url = `${base}/kc`;
        c.runtime.keycloakHealthUrl = `${base}/kc/health/ready`;
        c.vault.url = `${base}/vault/`;
        c.zulip.url = base;
      });
      const state = new AppState(config, specs(), setupAuthenticator);
      state.setMode("ready");
      const served = router(state);
      const bodies = await Promise.all(Array.from({ length: 20 }, async () => (await served.request("/healthz")).text()));
      expect(new Set(bodies).size).toBe(1);
      expect(JSON.parse(bodies[0] ?? "{}")["mode"]).toBe("ready");
      // Twenty calls, one probe of each of the three services.
      expect(probes).toBe(3);
      await Bun.sleep(1100);
      await served.request("/healthz");
      expect(probes).toBe(6);
    } finally {
      await stub.stop(true);
    }
  });

  test("a round of probes the start began answers the first healthz calls", async () => {
    let probes = 0;
    const probed = Promise.withResolvers<void>();
    const stub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        probes += 1;
        if (probes === 3) probed.resolve();
        const path = new URL(request.url).pathname;
        return new Response(null, { status: path === "/health" && request.headers.get("host") !== "localhost" ? 400 : 200 });
      },
    });
    try {
      const base = `http://127.0.0.1:${stub.port}`;
      const config = configWith((c) => {
        c.keycloak.url = `${base}/kc`;
        c.runtime.keycloakHealthUrl = `${base}/kc/health/ready`;
        c.vault.url = `${base}/vault/`;
        c.zulip.url = base;
      });
      const state = new AppState(config, specs(), setupAuthenticator);
      state.setMode("ready");
      probeEarly(state);
      // The round runs before any call comes.
      await probed.promise;
      const served = router(state);
      const bodies = await Promise.all(Array.from({ length: 5 }, async () => (await served.request("/healthz")).text()));
      expect(new Set(bodies).size).toBe(1);
      expect(JSON.parse(bodies[0] ?? "{}")["mode"]).toBe("ready");
      // The start's round, and no other.
      expect(probes).toBe(3);
    } finally {
      await stub.stop(true);
    }
  });

  test("in setup mode the start probes nothing", async () => {
    let probes = 0;
    const stub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => ((probes += 1), new Response(null)) });
    try {
      const config = configWith((c) => {
        c.keycloak.url = `http://127.0.0.1:${stub.port}/kc`;
      });
      const state = new AppState(config, specs(), setupAuthenticator);
      probeEarly(state);
      expect(JSON.parse(await (await router(state).request("/healthz")).text())["mode"]).toBe("setup");
      expect(probes).toBe(0);
    } finally {
      await stub.stop(true);
    }
  });

  test("bad request bodies answer the JSON error shape", async () => {
    const json = "application/json";
    let answer = await send(app(), "/api/v1/test/named", json, "{}");
    expect([answer.status, answer.kind]).toEqual([422, "application/json"]);
    const body = JSON.parse(answer.body) as { error: { code: string; message: string; hint: string } };
    expect(body.error.code).toBe("invalid_body");
    expect(body.error.message).toStartWith("Failed to deserialize the JSON body into the target type: ");
    expect(body.error.hint).toBe("Check the request against the API reference.");
    answer = await send(app(), "/api/v1/test/named", json, "{nope");
    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body).error.code).toBe("bad_request");
    answer = await send(app(), "/api/v1/test/named", undefined, "{}");
    expect(answer.status).toBe(415);
    expect(JSON.parse(answer.body).error.code).toBe("unsupported_media_type");
  });

  test("rejections outside /api/ stay plain text", async () => {
    const state = new AppState(Config.default(), [
      {
        id: "page",
        name: "Page",
        defaultEnabled: true,
        migrations: null,
        routes: () => {
          const pages = new Hono<OmzEnv>();
          pages.post("/page/named", async (c) => {
            await jsonBody(c, Named);
            return c.text("ok");
          });
          return pages;
        },
        openapi: emptyOpenApi,
      },
    ], setupAuthenticator);
    const answer = await send(router(state), "/page/named", undefined, "{}");
    expect(answer.status).toBe(415);
    expect(answer.kind.startsWith("text/plain")).toBe(true);
    expect(answer.body).toBe("Expected request with `Content-Type: application/json`");
  });

  test("other plain text answers pass unchanged", async () => {
    for (const uri of ["/api/v1/test/upstream", "/api/v1/test/ping"]) {
      const [, text] = await call(app(), "GET", uri);
      expect(text === "upstream says no" || text === "pong").toBe(true);
    }
    const [status, body] = await call(app(), "GET", "/api/v1/test/plain");
    expect(status).toBe(404);
    expect(body.startsWith('{"error"')).toBe(true);
  });

  test("modules list with their state", async () => {
    const [status, body] = await getJson(app(), "/api/modules");
    expect(status).toBe(200);
    expect(body).toEqual({
      items: [
        { id: "test", name: "Test", enabled: true, kind: "built_in" },
        { id: "off", name: "Off", enabled: false, kind: "built_in" },
      ],
      next_cursor: null,
    });
  });

  test("disabled modules answer 404", async () => {
    expect(await call(app(), "GET", "/api/v1/test/ping")).toEqual([200, "pong"]);
    const [status, body] = await getJson(app(), "/api/v1/off/ping");
    expect(status).toBe(404);
    expect(body).toEqual({
      error: {
        code: "module_disabled",
        message: "the off module is disabled",
        hint: "An admin can enable it under Settings, Modules.",
      },
    });
    // The gate covers the whole route, other methods too (axum's route_layer).
    const [other] = await call(app(), "POST", "/api/v1/off/ping");
    expect(other).toBe(404);
  });

  test("the authenticator runs on every request", async () => {
    const config = configWith((c) => {
      c.setupToken = new Secret("tok");
    });
    expect(await call(app(config), "GET", "/api/v1/test/whoami", "Setup tok")).toEqual([200, "setup"]);
    const [status, body] = await call(app(config), "GET", "/healthz", "Setup bad");
    expect(status).toBe(401);
    expect(JSON.parse(body).error.code).toBe("unauthorized");
    // Without credentials /healthz is open.
    expect((await call(app(config), "GET", "/healthz"))[0]).toBe(200);
  });

  test("only admins toggle modules", async () => {
    const [status] = await call(app(), "PATCH", "/api/modules/off");
    expect(status).toBe(401);
    const admin = appWith(Config.default(), adminAuthenticator);
    const response = await admin.request("/api/modules/off", {
      method: "PATCH",
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      body: '{"enabled":true}',
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("not_ready");
  });

  test("the module toggle body is checked before the caller, as axum's extractors run in order", async () => {
    const json = { "content-type": "application/json" };
    const empty = await patchOff(json, "{}");
    expect([empty.status, empty.body.error.code]).toEqual([422, "invalid_body"]);
    expect(empty.body.error.message).toStartWith("Failed to deserialize the JSON body into the target type: ");
    const none = await patchOff(json, '{"enabled":null}');
    // `enabled: bool` is not an Option: null is a 422 too (the text after the prefix is core's serde layer's).
    expect([none.status, none.body.error.code]).toEqual([422, "invalid_body"]);
    expect(none.body.error.message.startsWith("Failed to deserialize the JSON body into the target type: ")).toBe(true);
    const text = await patchOff(json, '{"enabled":"yes"}');
    expect(text.status).toBe(422);
    expect((await patchOff({}, '{"enabled":true}')).status).toBe(415);
    expect((await patchOff(json, '{"enabled":true,"other":1}')).status).toBe(401);
  });

  test("unknown paths answer JSON 404 without a web app", async () => {
    for (const uri of ["/api/nope", "/people"]) {
      const [status, body] = await getJson(app(), uri);
      expect(status).toBe(404);
      expect(body).toEqual({ error: { code: "not_found", message: "route not found", hint: "Check the id or path." } });
      expect((await app().request(uri)).headers.get("content-type")).toBe("application/json");
    }
    expect((await app().request("/api/v1/off/ping")).headers.get("content-type")).toBe("application/json");
  });

  test("the web app falls back to index.html", async () => {
    const config = configWith((c) => {
      c.webDir = webDir();
    });
    for (const [uri, expected] of [
      ["/", "<html>shell</html>"],
      ["/app.js", "boot()"],
      ["/people/42", "<html>shell</html>"],
      ["/install", "<html>shell</html>"],
    ] as const) {
      expect(await call(app(config), "GET", uri)).toEqual([200, expected]);
    }
    const [status] = await getJson(app(config), "/api/nope");
    expect(status).toBe(404);
    const page = await app(config).request("/people/42");
    expect(page.headers.get("content-type")).toBe("text/html");
    expect(page.headers.get("cache-control")).toBe("no-cache");
    const script = await app(config).request("/app.js");
    expect(script.headers.get("content-type")).toBe("text/javascript");
    expect(script.headers.get("cache-control")).toBeNull();
  });

  test("a known path with another method answers 405 with axum's Allow, with or without the web app", async () => {
    for (const config of [Config.default(), configWith((c) => (c.webDir = webDir()))]) {
      for (const [method, uri, allow] of [
        ["DELETE", "/api/v1/test/ping", "GET,HEAD"],
        ["POST", "/healthz", "GET,HEAD"],
        ["POST", "/api/modules", "GET,HEAD"],
        ["GET", "/api/modules/off", "PATCH"],
        ["PUT", "/api/openapi.json", "GET,HEAD"],
        ["DELETE", "/api/v1/test/items/7", "GET,HEAD,POST"],
        ["POST", "/api/v1/test/items/special", "GET,HEAD"],
      ] as const) {
        const response = await app(config).request(uri, { method });
        expect([uri, response.status]).toEqual([uri, 405]);
        expect(response.headers.get("allow")).toBe(allow);
        expect(response.headers.get("x-omz-version")).toBe(VERSION);
        expect(response.headers.get("content-type")).toBeNull();
        expect(await response.text()).toBe("");
      }
    }
    // A path no route has: the web app allows GET and HEAD only; without it every method is a JSON 404.
    const web = await app(configWith((c) => (c.webDir = webDir()))).request("/people", { method: "POST" });
    expect(web.status).toBe(405);
    expect(web.headers.get("allow")).toBe("GET,HEAD");
    expect(await web.text()).toBe("");
    const none = await app().request("/people", { method: "POST" });
    expect(none.status).toBe(404);
    expect(((await none.json()) as { error: { message: string } }).error.message).toBe("route not found");
  });

  test("HEAD answers like GET without a body", async () => {
    for (const uri of ["/healthz", "/api/v1/test/ping", "/api/v1/test/plain", "/nope"]) {
      const get = await app().request(uri);
      const body = new Uint8Array(await get.arrayBuffer());
      const request = new Request(`http://localhost${uri}`, { method: "HEAD" });
      const response = await app().fetch(request);
      expect([uri, response.status]).toEqual([uri, get.status]);
      expect(response.headers.get("x-omz-version")).toBe(VERSION);
      // The listener gives Bun the GET response, including its body. Bun answers HEAD with the exact size.
      // Wire-level coverage is in `listen.test.ts`. axum sets the exact body size before dropping the body.
      const full = HEAD_ANSWERS.get(request);
      expect([uri, new Uint8Array(await (full ?? new Response(null)).arrayBuffer())]).toEqual([uri, body]);
      // The layers saw the GET answer: a rejection is rewritten as JSON for HEAD too.
      expect([uri, response.headers.get("content-type")]).toEqual([uri, get.headers.get("content-type")]);
      expect(await response.text()).toBe("");
    }
  });

  test("static segments beat parameters, which beat catch-alls", async () => {
    expect(await call(app(), "GET", "/api/v1/test/items/special")).toEqual([200, "special"]);
    expect(await call(app(), "GET", "/api/v1/test/items/7")).toEqual([200, "item 7"]);
    expect(await call(app(), "POST", "/api/v1/test/items/7")).toEqual([200, "posted"]);
    expect(await call(app(), "GET", "/api/v1/test/files/a/b")).toEqual([200, "files"]);
    // A catch-all needs a non-empty rest; the service proxy's `/api/{*rest}` takes the rest.
    const [status, body] = await getJson(app(), "/api/v1/test/files/");
    expect(status).toBe(404);
    expect((body as { error: { message: string } }).error.message).toBe("route not found");
    // A parameter does not match an empty last segment.
    expect((await call(app(), "GET", "/api/v1/test/items/"))[0]).toBe(404);
  });

  test("the path picks the route first, then the method: 405 even when a less specific route has it", async () => {
    // One router with the generic routes registered first, and the same routes split over two modules.
    for (const modules of [
      [erpModule("erp", [erpGeneric, erpSpecific])],
      [erpModule("erpa", [erpGeneric]), erpModule("erpb", [erpSpecific])],
    ]) {
      const served = router(new AppState(Config.default(), modules, setupAuthenticator));
      const ask = async (method: string, uri: string) => {
        const response = await served.request(uri, { method });
        return [response.status, response.headers.get("allow"), await response.text()];
      };
      expect(await ask("GET", "/api/v1/erp/approvals/x/comments")).toEqual([405, "POST", ""]);
      expect(await ask("POST", "/api/v1/erp/approvals/x/comments")).toEqual([200, null, "approval comment"]);
      expect(await ask("GET", "/api/v1/erp/invoices/x/comments")).toEqual([200, null, "generic invoices"]);
      expect(await ask("POST", "/api/v1/erp/invoices/x/comments")).toEqual([405, "GET,HEAD", ""]);
      // Both have GET: the static segment wins whatever the order.
      expect(await ask("GET", "/api/v1/erp/approvals/x")).toEqual([200, null, "approval"]);
      expect(await ask("GET", "/api/v1/erp/invoices/x")).toEqual([200, null, "generic doc"]);
      expect(await ask("DELETE", "/api/v1/erp/approvals/x")).toEqual([405, "GET,HEAD", ""]);
      // The catch-all comes last and takes every method.
      expect(await ask("GET", "/api/v1/erp/invoices/x/comments/more")).toEqual([200, null, "erp rest"]);
      expect(await ask("PUT", "/api/v1/erp/x")).toEqual([200, null, "erp rest"]);
    }
  });

  test("a module's middleware stays on its own paths", async () => {
    const state = new AppState(
      Config.default(),
      [layeredSpec("closed", "/api/v1/closed/x"), layeredSpec("open", "/api/v1/open/x")],
      setupAuthenticator,
    );
    const response = await router(state).request("/api/v1/open/x");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("open");
    expect(response.headers.get("x-open")).toBe("1");
    expect(response.headers.get("x-closed")).toBeNull();
    expect((await router(state).request("/api/v1/closed/x")).status).toBe(404);
  });

  test("every answer carries the version", async () => {
    const config = configWith((c) => (c.webDir = webDir()));
    for (const [method, uri] of [
      ["GET", "/healthz"],
      ["GET", "/api/nope"],
      ["GET", "/api/v1/off/ping"],
      ["GET", "/api/modules"],
      ["GET", "/"],
      ["POST", "/people"],
    ] as const) {
      const response = await app(config).request(uri, { method });
      expect([uri, response.headers.get("x-omz-version")]).toEqual([uri, VERSION]);
    }
  });

  test("the API description answers its serialized text", async () => {
    const response = await app().request("/api/openapi.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(await response.text())).toHaveProperty("openapi");
  });

  test("built-in module ids are unique", () => {
    const specsOfAll = all();
    const ids = new Set(specsOfAll.map((spec) => spec.id));
    expect(ids.size).toBe(specsOfAll.length);
    if (!missing("../modules/people/index.ts")) expect(ids.has("people")).toBe(true);
  });

  test("boot without a database stays in setup", async () => {
    const state = await boot(Config.default());
    expect(state.mode()).toBe("setup");
    expect(() => state.db()).toThrow();
    if (!missing("../modules/docs/index.ts")) expect(state.module("docs")?.state()).toBe("disabled");
  });

  test("boot with a database migrates and serves module toggles", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const config = configWith((c) => {
      c.databaseUrl = new Secret(temp.url);
    });
    const booted = await boot(config);
    try {
      expect(() => booted.db()).not.toThrow();
      const state = new AppState(config, specs(), adminAuthenticator);
      await state.attachDb(await temp.connect());
      try {
        let [status, body] = await call(router(state), "PATCH", "/api/modules/off", "Bearer admin");
        expect(status).toBe(200);
        expect(JSON.parse(body)).toEqual({ id: "off", name: "Off", enabled: true, kind: "built_in" });
        [status, body] = await call(router(state), "PATCH", "/api/modules/nope", "Bearer admin");
        expect([status, JSON.parse(body).error.message]).toEqual([404, "module not found"]);
        // Each switch is in the audit log: who, which module and version, and the outcome.
        const audited = await state
          .db()
          .sql.unsafe("SELECT action, target, data FROM omz.audit_log WHERE action LIKE 'modules.%' ORDER BY id");
        expect(audited.map((r) => [r["action"], r["target"], r["data"]])).toEqual([
          ["modules.enable", "module:off", { kind: "built_in", outcome: "ok", version: VERSION }],
          ["modules.enable", "module:nope", { error: "not_found", kind: "built_in", outcome: "failed", version: null }],
        ]);
        if (!missing("../modules/services/index.ts")) await serviceModulesSwitchLikeBuiltInOnes(state);
      } finally {
        await state.db().close();
      }
    } finally {
      await booted.db().close();
      await temp.drop();
    }
  });

  test("the local admin token from the loopback is local root", async () => {
    const dir = tempDir();
    localAdmin.rotate(dir);
    const token = localAdmin.read(dir);
    const config = configWith((c) => {
      c.dataDir = dir;
    });
    const state = new AppState(config, specs(), setupAuthenticator);
    const whoami = async (peer: string | undefined, auth: string): Promise<[number, string]> => {
      const env = peer === undefined ? {} : { peer: { address: peer, port: 40000 } };
      const response = await router(state).request("/api/v1/test/whoami", { headers: { authorization: auth } }, env);
      return [response.status, await response.text()];
    };
    const local = `Local ${token}`;
    expect(await whoami("127.0.0.1", local)).toEqual([200, "local_root"]);
    expect((await whoami("203.0.113.7", local))[0]).toBe(401);
    expect((await whoami(undefined, local))[0]).toBe(401);
    expect((await whoami("127.0.0.1", "Local nope"))[0]).toBe(401);
  });

  // `index.ts` re-exports `serve.ts`, which needs every module that runs background work.
  const serveNeeds = ["docs", "erp", "notify", "proxmox", "services", "setup", "sign", "tasks"];
  const serveReady = serveNeeds.every((id) => !missing(`../modules/${id}/index.ts`));
  test("the server's index exports the router and boot", async () => {
    if (!serveReady) return;
    const server = await import("./index.ts");
    for (const name of [
      "router",
      "stamp",
      "authenticate",
      "enabledGate",
      "boot",
      "healthz",
      "listModules",
      "setModule",
      "openapi",
      "noRoute",
      "asError",
      "jsonRejections",
      "RETRY_SECONDS",
      "webApp",
      "serve",
      "serveCommand",
      "ServeError",
    ]) {
      expect(server).toHaveProperty(name);
    }
  });
});

/// Heap one request may keep and still count as keeping nothing; a /healthz whose probe answers stay reachable keeps 23 KiB.
const KEPT_PER_REQUEST = 200;

/// Objects of one type one request may add and still count as adding none. A request that keeps one adds one.
const OBJECTS_PER_REQUEST = 0.5;

describe("memory", () => {
  describe("a request through the router keeps nothing", () => {
    let stub: ReturnType<typeof servicesStub> | undefined;
    let served: ReturnType<typeof router> | undefined;
    const statuses = new Set<number>();
    const get = async (path: string, auth?: string): Promise<void> => {
      if (served === undefined) throw new Error("no router");
      const env = { peer: { address: "127.0.0.1", port: 40000 } };
      const response = await served.request(path, { headers: auth === undefined ? {} : { authorization: auth } }, env);
      await response.text();
      statuses.add(response.status);
    };
    const heap = new KeptObjects();

    // The first requests load and compile what every later one uses, in a hook so the tests do not pay for it.
    beforeAll(async () => {
      const services = servicesStub(200);
      stub = services;
      const base = `http://127.0.0.1:${services.port}`;
      const config = configWith((c) => {
        c.keycloak.url = `${base}/kc`;
        c.runtime.keycloakHealthUrl = `${base}/kc/health/ready`;
        c.vault.url = `${base}/vault/`;
        c.zulip.url = base;
      });
      const state = new AppState(config, specs(), adminAuthenticator);
      state.setMode("ready");
      served = router(state);
      for (let i = 0; i < 400; i += 1) {
        await get("/api/v1/test/whoami", "Bearer admin");
        await get("/healthz");
      }
      // The first test starts from this reading.
      await heap.read();
    });
    afterAll(async () => {
      await stub?.stop(true);
    });

    // The heap here is four times the TLS tests' heap, so each test reads it once more only.
    test("an authenticated route", async () => {
      const kept = await heap.perCall(() => get("/api/v1/test/whoami", "Bearer admin"), 400, false);
      expect(kept.bytes).toBeLessThan(KEPT_PER_REQUEST);
      expect(kept.objects).toBeLessThan(OBJECTS_PER_REQUEST);
      expect([...statuses]).toEqual([200]);
    });

    test("/healthz with its three probes", async () => {
      const kept = await heap.perCall(() => get("/healthz"), 400, false);
      expect(kept.bytes).toBeLessThan(KEPT_PER_REQUEST);
      expect(kept.objects).toBeLessThan(OBJECTS_PER_REQUEST);
      expect([...statuses]).toEqual([200]);
    });
  });
});
