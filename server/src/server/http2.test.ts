//! The whole server router behind a TLS listener answers the same over HTTP/2 as over HTTP/1.1 (status, headers
//! but the per-connection ones, body), as hyper's h2 and h1 servers did for axum; event streams share one HTTP/2
//! connection and their cancellation reaches the handlers; `omzero serve` speaks HTTP/2 too.

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import net from "node:net";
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
  jsonResponse,
  type ModuleSpec,
  NIL_UUID,
  type OmzEnv,
  OmzError,
  type OpenApi,
  pathParam,
  SocketAddr,
  setupAuthenticator,
  VERSION,
} from "../core/index.ts";
import { Handle, serveOn, type ServeEnv } from "./listen.ts";
import { bounded, h1Request, h2Connect, h2Events, h2Request, makeCert, pinnedTls } from "./listen-testing.ts";

// Sibling modules other threads write; stubbed only while their files are missing.
const missing = (path: string): boolean => !existsSync(new URL(path, import.meta.url));
const LOCAL_ADMIN_FILE = "local-admin.token";
if (missing("../lib/update/index.ts")) {
  mock.module("../lib/update/index.ts", () => ({ CURRENT: VERSION, VERSION_HEADER: "x-omz-version" }));
}
/// The local admin token as crates/omz-setup/src/local_admin.rs checks it.
const stubLocalAdmin = {
  rotate: (dataDir: string) =>
    writeFileSync(join(dataDir, LOCAL_ADMIN_FILE), Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"), {
      mode: 0o600,
    }),
  read: (dataDir: string): string => readFileSync(join(dataDir, LOCAL_ADMIN_FILE), "utf8").trim(),
  actor: (dataDir: string, headers: Headers, peer: { address: string } | undefined) => {
    const value = headers.get("authorization");
    if (value === null || !value.startsWith("Local ")) return undefined;
    const loopback = peer !== undefined && (peer.address.startsWith("127.") || peer.address === "::1");
    let expected = "";
    try {
      expected = stubLocalAdmin.read(dataDir);
    } catch {
      expected = "";
    }
    if (loopback && expected !== "" && expected === value.slice("Local ".length).trim()) return Actor.localRoot();
    throw OmzError.unauthorized();
  },
};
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
  setup: { localAdmin: stubLocalAdmin },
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
const { localAdmin } = (await import("../modules/setup/index.ts")) as unknown as {
  localAdmin: { rotate(dataDir: string): void; read(dataDir: string): string };
};

let dir = "";
let pair = { cert: "", key: "" };
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "omz-http2-"));
  pair = makeCert(dir, "pinned.test");
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/// What the test module's endless event streams saw.
const streams = { started: 0, aborted: 0, cancelled: 0 };

const Named = z.object({ name: z.string() });

/// The routes of router.test.ts and mcp.test.ts, plus bodies and event streams of every size.
function testRoutes(): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/test/ping", (c) => c.text("pong"));
  app.post("/api/v1/test/named", async (c) => {
    await jsonBody(c, Named);
    return c.text("ok");
  });
  app.get("/api/v1/test/plain", (c) => c.text("Failed to deserialize the JSON body, says upstream", 404));
  app.get("/api/v1/test/upstream", (c) => c.text("upstream says no", 400));
  app.get("/api/v1/test/whoami", (c) => c.text(actorOf(c).kind()));
  app.get("/api/v1/test/items/:id", (c) => {
    const verbose = c.req.query("verbose");
    return jsonResponse({ id: pathParam(c, "id"), verbose: verbose === undefined ? null : verbose === "true", actor: actorOf(c).kind() });
  });
  app.get("/api/v1/test/items/special", (c) => c.text("special"));
  app.post("/api/v1/test/items/:id", () => new Response("posted"));
  app.get("/api/v1/test/files/*", (c) => c.text("files"));
  app.post("/api/v1/test/size", async (c) => c.text(String((await c.req.arrayBuffer()).byteLength)));
  app.get("/api/v1/test/big", () => new Response("0123456789abcdef".repeat(65_536), { headers: { "content-type": "text/plain" } }));
  app.get("/api/v1/test/cookies", () => {
    const headers = new Headers({ "content-type": "text/plain" });
    headers.append("set-cookie", "a=1; Path=/; HttpOnly");
    headers.append("set-cookie", "b=2; Path=/");
    return new Response("cookies", { headers });
  });
  app.get("/api/v1/test/version", (c) => c.text((c.env as ServeEnv).httpVersion));
  // A route for signed-in callers only, as `/api/me`.
  app.get("/api/v1/test/me", (c) => {
    if (actorOf(c).isAnonymous()) throw OmzError.unauthorized();
    return c.text(actorOf(c).kind());
  });
  // The request's own headers, but the ones each client adds.
  app.get("/api/v1/test/echo", (c) => {
    const seen: Record<string, string> = {};
    for (const [name, value] of c.req.raw.headers) if (name.startsWith("x-") || name === "authorization") seen[name] = value;
    return jsonResponse({ seen, url: c.req.url });
  });
  // Three events, a little apart, then the end.
  app.get("/api/v1/test/events", () => {
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const n of [1, 2, 3]) {
          controller.enqueue(new TextEncoder().encode(`data: ${n}\n\n`));
          await Bun.sleep(20);
        }
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  // One event, then nothing until the client goes away.
  app.get("/api/v1/test/forever", (c) => {
    streams.started += 1;
    c.req.raw.signal.addEventListener("abort", () => {
      streams.aborted += 1;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: hello\n\n"));
      },
      cancel() {
        streams.cancelled += 1;
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  return app;
}

function testApi(): OpenApi {
  return {
    openapi: "3.1.0",
    info: { title: "", version: "" },
    paths: {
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
  };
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
      openapi: emptyOpenApi,
    },
    mcp.spec(),
  ];
}

const authenticator: Authenticator = (state, headers) => {
  const value = headers.get("authorization");
  if (value === "Bearer admin") {
    return Promise.resolve(Actor.user({ id: NIL_UUID, email: "admin@example.com", roles: ["admin"] }));
  }
  if (value === "Bearer omz_k_test") {
    return Promise.resolve(Actor.apiKey({ key_id: NIL_UUID, owner: NIL_UUID, scopes: ["admin"] }));
  }
  return setupAuthenticator(state, headers);
};

/// The router of a server whose data directory holds a local admin token, served over TLS on the loopback.
async function served(): Promise<{ port: number; token: string; stop(): Promise<void> }> {
  const dataDir = mkdtempSync(join(dir, "data-"));
  localAdmin.rotate(dataDir);
  const config = Config.default();
  config.dataDir = dataDir;
  const app = router(new AppState(config, specs(), authenticator));
  const handle = new Handle();
  const running = serveOn(SocketAddr.of("127.0.0.1", 0), app, { tls: pinnedTls(pair), handle });
  const addr = await bounded(Promise.race([handle.listening(), running.then(() => Promise.reject(new Error("ended")))]), "listening");
  return {
    port: addr.port,
    token: localAdmin.read(dataDir),
    async stop() {
      handle.gracefulShutdown(1000);
      await bounded(running, "shutdown");
    },
  };
}

/// One request as both protocols send it.
interface Case {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

/// What a client can compare of an answer: status, headers without the per-connection ones and the date, body.
interface Seen {
  status: number;
  headers: [string, string][];
  body: string;
}

/// Headers that belong to one HTTP/1.1 connection (HTTP/2 has none), and the clock.
const PER_CONNECTION = new Set(["connection", "keep-alive", "transfer-encoding", "date"]);

/// `request` over HTTP/1.1 or HTTP/2 with Bun's client (the same request headers either way).
async function send(port: number, request: Case, protocol: "http1.1" | "http2"): Promise<Seen> {
  const init = {
    method: request.method ?? "GET",
    headers: request.headers,
    body: request.body,
    protocol,
    redirect: "manual",
    tls: { rejectUnauthorized: false },
  } as RequestInit;
  const response = await bounded(fetch(`https://127.0.0.1:${port}${request.path}`, init), `${protocol} ${request.path}`);
  const headers: [string, string][] = [];
  for (const [name, value] of response.headers) {
    if (!PER_CONNECTION.has(name) && name !== "set-cookie") headers.push([name, value]);
  }
  for (const cookie of response.headers.getSetCookie()) headers.push(["set-cookie", cookie]);
  headers.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { status: response.status, headers, body: await bounded(response.text(), `${protocol} body of ${request.path}`) };
}

/// A JSON-RPC call to `/mcp`, as mcp.test.ts sends it.
function rpc(method: string, params: unknown, auth?: string): Case {
  return {
    method: "POST",
    path: "/mcp",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(auth === undefined ? {} : { authorization: auth }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  };
}

describe("the server router over HTTP/2", () => {
  test("answers every request as over HTTP/1.1", async () => {
    const server = await served();
    const json = { "content-type": "application/json" };
    const cases: Case[] = [
      { path: "/healthz" },
      { method: "HEAD", path: "/healthz" },
      { method: "POST", path: "/healthz" },
      { path: "/api/v1/test/ping" },
      { method: "HEAD", path: "/api/v1/test/ping" },
      { method: "DELETE", path: "/api/v1/test/ping" },
      { method: "POST", path: "/api/v1/test/named", headers: json, body: '{"name":"x"}' },
      { method: "POST", path: "/api/v1/test/named", headers: json, body: '{"name":1}' },
      { method: "POST", path: "/api/v1/test/named", headers: json, body: "{" },
      { method: "POST", path: "/api/v1/test/named", body: '{"name":"x"}' },
      { path: "/api/v1/test/plain" },
      { path: "/api/v1/test/upstream" },
      { path: "/api/v1/test/items/special" },
      { path: "/api/v1/test/items/7?verbose=true" },
      { method: "POST", path: "/api/v1/test/items/7" },
      { path: "/api/v1/test/files/a/b" },
      { path: "/api/v1/test/whoami" },
      { path: "/api/v1/test/whoami", headers: { authorization: "Bearer admin" } },
      { path: "/api/v1/test/whoami", headers: { authorization: `Local ${server.token}` } },
      { path: "/api/v1/test/whoami", headers: { authorization: "Local nope" } },
      { path: "/api/modules" },
      { method: "PATCH", path: "/api/modules/off", headers: json, body: '{"enabled":true}' },
      { method: "PATCH", path: "/api/modules/off", headers: { ...json, authorization: "Bearer admin" }, body: '{"enabled":false}' },
      { path: "/api/v1/off/ping" },
      { path: "/api/v1/nope" },
      { path: "/nope" },
      { path: "/api/openapi.json" },
      { method: "POST", path: "/api/v1/test/size", body: "x".repeat(1 << 20) },
      { path: "/api/v1/test/big" },
      { path: "/api/v1/test/cookies" },
      { path: "/api/v1/test/events" },
      rpc("tools/list", {}),
      rpc("tools/list", {}, "Bearer omz_k_test"),
      rpc("tools/call", { name: "test_get", arguments: { id: "7" } }, "Bearer omz_k_test"),
    ];
    try {
      for (const request of cases) {
        const h1 = await send(server.port, request, "http1.1");
        const h2 = await send(server.port, request, "http2");
        expect({ request: `${request.method ?? "GET"} ${request.path}`, ...h2 }).toEqual({
          request: `${request.method ?? "GET"} ${request.path}`,
          ...h1,
        });
      }
      // The local admin token works over HTTP/2 because the peer is the real one, the loopback.
      expect((await send(server.port, cases[18] as Case, "http2")).body).toBe("local_root");
      expect((await send(server.port, { path: "/api/v1/test/version" }, "http1.1")).body).toBe("HTTP/1.1");
      expect((await send(server.port, { path: "/api/v1/test/version" }, "http2")).body).toBe("HTTP/2.0");
    } finally {
      await server.stop();
    }
  });

  test("header values with spaces or tabs at either end answer as over HTTP/1.1, as hyper's h2 took them", async () => {
    const server = await served();
    const session = await h2Connect(server.port);
    const printable = Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) => String.fromCharCode(0x21 + i)).join("");
    const cases: [string, [string, string][]][] = [
      ["/api/v1/test/me", [["authorization", "Bearer "]]],
      ["/api/v1/test/me", [["authorization", "Bearer\t"]]],
      ["/api/v1/test/me", [["authorization", " Bearer admin "]]],
      ["/api/v1/test/whoami", [["authorization", "Bearer admin\t "]]],
      [
        "/api/v1/test/echo",
        [
          ["authorization", "Bearer "],
          ["x-lead-space", " v"],
          ["x-trail-space", "v "],
          ["x-lead-tab", "\tv"],
          ["x-trail-tab", "v\t"],
          ["x-both", " \t v w \t "],
          ["x-blank", " "],
          ["x-empty", ""],
          ["x-inner", "a  b"],
          ["x-printable", ` ${printable} `],
        ],
      ],
      ["/api/v1/test/echo", [["x-plain", "v"]]],
    ];
    try {
      for (const [path, headers] of cases) {
        const h1 = await h1Request(server.port, path, headers);
        const h2 = await h2Request(session, path, { headers: Object.fromEntries(headers) });
        const label = JSON.stringify(headers);
        expect([label, h2.status, h2.headers["content-type"], h2.body]).toEqual([label, h1.status, h1.type, h1.body]);
      }
      // v0.2.5 answered an empty bearer token over HTTP/2 with its 401, not a reset stream.
      const me = await h2Request(session, "/api/v1/test/me", { headers: { authorization: "Bearer " } });
      expect([me.status, JSON.parse(me.body)]).toEqual([
        401,
        { error: { code: "unauthorized", message: "sign-in required", hint: "Sign in, or send an API key as Authorization: Bearer." } },
      ]);
      expect((await h2Request(session, "/api/v1/test/whoami", { headers: { authorization: " Bearer admin\t" } })).body).toBe("user");
      const echo = JSON.parse((await h2Request(session, "/api/v1/test/echo", { headers: { "x-both": "\t v " } })).body) as {
        seen: Record<string, string>;
        url: string;
      };
      expect(echo).toEqual({ seen: { "x-both": "v" }, url: `https://127.0.0.1:${server.port}/api/v1/test/echo` });
      // The connection is still open after the rewritten blocks, and plain requests answer on it.
      expect((await h2Request(session, "/healthz")).status).toBe(200);
    } finally {
      session.close();
      await server.stop();
    }
  });

  test("ten event streams, /healthz and an API call share one HTTP/2 connection; cancelling reaches the handlers", async () => {
    const server = await served();
    const session = await h2Connect(server.port);
    const before = { ...streams };
    try {
      const open = await Promise.all(Array.from({ length: 10 }, () => h2Events(session, "/api/v1/test/forever")));
      expect(streams.started - before.started).toBe(10);
      const health = await h2Request(session, "/healthz");
      expect(health.status).toBe(200);
      expect((JSON.parse(health.body) as { ok: boolean }).ok).toBe(true);
      expect(health.headers["x-omz-version"]).toBe(VERSION);
      const item = await h2Request(session, "/api/v1/test/items/7", { headers: { authorization: "Bearer admin" } });
      expect([item.status, JSON.parse(item.body)]).toEqual([200, { id: "7", verbose: null, actor: "user" }]);
      const named = await h2Request(session, "/api/v1/test/named", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"name":1}',
      });
      expect(named.status).toBe(422);
      expect(streams.aborted - before.aborted).toBe(0);
      for (const stream of open) stream.close(http2.constants.NGHTTP2_CANCEL);
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && (streams.aborted - before.aborted < 10 || streams.cancelled - before.cancelled < 10)) {
        await Bun.sleep(20);
      }
      expect([streams.aborted - before.aborted, streams.cancelled - before.cancelled]).toEqual([10, 10]);
      expect((await h2Request(session, "/healthz")).status).toBe(200);
    } finally {
      session.close();
      await server.stop();
    }
  });
});

/// A port nothing listens on right now.
async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

const SERVE_NEEDS = ["docs", "erp", "notify", "proxmox", "services", "setup", "sign", "tasks"];
const serveReady = SERVE_NEEDS.every((id) => !missing(`../modules/${id}/index.ts`));
if (!serveReady) process.stderr.write("skipped: serving over HTTP/2 end to end needs every module that runs background work\n");

describe("omzero serve over HTTP/2", () => {
  test(
    "health, the setup state and refused calls answer as over HTTP/1.1; SIGTERM drains",
    async () => {
      if (!serveReady) return;
      const data = mkdtempSync(join(dir, "serve-"));
      const port = await freePort();
      const path = join(data, "server.toml");
      // The service URLs are given, so preparing needs no K3s node.
      writeFileSync(
        path,
        `listen = "127.0.0.1:${port}"\ndata_dir = "${data}"\n` +
          '[keycloak]\nurl = "http://192.0.2.10:30900/kc"\n[vault]\nurl = "http://192.0.2.10:30901"\n' +
          '[zulip]\nurl = "http://192.0.2.10:30902"\n[runtime]\nkeycloak_health_url = "http://192.0.2.10:30900/kc/health/ready"\n' +
          `[services]\ninternal_port = ${await freePort()}\n[bouncer]\nlisten = "127.0.0.1:${await freePort()}"\n`,
      );
      const env: Record<string, string> = { ...(process.env as Record<string, string>), OMZ_PUBLIC_IP: "none" };
      delete env["OMZ_DATABASE_URL"];
      // A process of its own: setup runs once per process, as Rust's OnceLock.
      const child = Bun.spawn([process.execPath, new URL("../main.ts", import.meta.url).pathname, "serve", "--config", path], {
        env,
        stdout: "ignore",
        stderr: "pipe",
        timeout: 50_000,
      });
      try {
        const deadline = Date.now() + 30_000;
        let up = false;
        while (!up) {
          try {
            up = (await send(port, { path: "/healthz" }, "http2")).status === 200;
          } catch {
            expect(Date.now() < deadline).toBe(true);
            await Bun.sleep(100);
          }
        }
        const json = { "content-type": "application/json" };
        for (const request of [
          { path: "/healthz" },
          { path: "/api/setup/state" },
          { method: "POST", path: "/api/setup/database", headers: json, body: '{"url":"postgres://u:p@h/db"}' },
          { path: "/api/v1/nope" },
          rpc("tools/list", {}),
        ] satisfies Case[]) {
          const h1 = await send(port, request, "http1.1");
          const h2 = await send(port, request, "http2");
          expect({ path: request.path, ...h2 }).toEqual({ path: request.path, ...h1 });
        }
        const session = await h2Connect(port);
        try {
          const health = await h2Request(session, "/healthz");
          expect((JSON.parse(health.body) as { mode: string }).mode).toBe("setup");
        } finally {
          session.close();
        }
      } finally {
        child.kill("SIGTERM");
      }
      expect(await bounded(child.exited, "the drain after SIGTERM", 15_000)).toBe(0);
      expect(await new Response(child.stderr).text()).toContain("shutting down");
    },
    60_000,
  );
});
