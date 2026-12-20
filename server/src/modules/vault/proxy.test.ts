//! Vaultwarden proxy behavior and compatibility coverage.
//! Tests cover core's HTTP client for plain requests and proxykit for WebSocket upgrades.
//! They also cover the npm ws `Receiver` and `Sender` frame relay.

import { describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import net from "node:net";
import { gzipSync } from "node:zlib";

import type { Server } from "bun";
import { Hono } from "hono";

import { Actor, type AppState, Config, NIL_UUID, onError, type OmzEnv, Secret, SocketAddr } from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import { Handle, type ServeEnv, serveOn } from "../../server/listen.ts";
import type { ProxyError as ProxyErrorClass } from "./proxy.ts";

// When the notify module is absent, mock its exports with a database-free stand-in.
// The stand-in makes registration notices a no-op.
if (!existsSync(new URL("../notify/index.ts", import.meta.url))) {
  mock.module("../notify/index.ts", () => ({
    Kind: { PasswordsWaiting: "passwords.waiting", PasswordsShared: "passwords.shared" },
    Notification: {
      new: (kind: string, title: string, body: string, link: string) => ({ kind, title, body, link, data: {} }),
    },
    nameOf: () => Promise.resolve("Someone"),
    personByEmail: () => Promise.resolve(undefined),
    send: () => Promise.resolve(undefined),
  }));
}

const proxy = await import("./proxy.ts");
const {
  Gate,
  Upstream,
  gate,
  judgedPath,
  isServerCredential,
  limits,
  mayRegister,
  resolver,
  routes,
  upstreamHeaders,
  withoutServerCredentials,
  withoutSessionCookie,
} = proxy;

const TOKEN = "admin-token";

// A Vaultwarden stand-in, as the Rust tests' axum mock

interface Vault {
  users: Record<string, unknown>[];
  calls: string[];
  session: number;
  /// What the hub still has to send of a `flood`, and whether its socket ever backed up.
  flood: { left: number; stalled: boolean };
}

/// A `flood` contains FLOOD_COUNT binary messages, each FLOOD_SIZE bytes.
/// The hub waits for `drain` when its buffered amount exceeds FLOOD_STALL.
const FLOOD_COUNT = 64;
const FLOOD_SIZE = 1024 * 1024;
const FLOOD_STALL = 4 * 1024 * 1024;
const FLOOD_MESSAGE = new Uint8Array(FLOOD_SIZE).fill(0x61);

/// Sends what is left of a flood while the hub's socket takes it.
function flood(vault: Vault, ws: { getBufferedAmount(): number; send(data: Uint8Array): number }): void {
  while (vault.flood.left > 0) {
    if (ws.getBufferedAmount() >= FLOOD_STALL) {
      vault.flood.stalled = true;
      return;
    }
    vault.flood.left -= 1;
    ws.send(FLOOD_MESSAGE);
  }
}

interface Fake {
  url: string;
  vault: Vault;
  listener: Server<undefined>;
}

function signedIn(vault: Vault, request: Request): boolean {
  return vault.session > 0 && (request.headers.get("cookie") ?? "") === `VW_ADMIN=s${vault.session}`;
}

function rawTarget(url: string): string {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

async function login(vault: Vault, request: Request): Promise<Response> {
  vault.calls.push("login");
  const form = new URLSearchParams(await request.text());
  if (form.get("token") !== TOKEN) return new Response("Invalid admin token", { status: 401 });
  vault.session += 1;
  return new Response("<html>", {
    headers: { "set-cookie": `VW_ADMIN=s${vault.session}; HttpOnly; Path=/vault/admin` },
  });
}

async function echo(request: Request): Promise<Response> {
  const headers: Record<string, string[]> = {};
  for (const [name, value] of request.headers) (headers[name] ??= []).push(value);
  const echoed = {
    method: request.method,
    uri: rawTarget(request.url),
    headers,
    body: await request.text(),
  };
  return Response.json(echoed, { status: 201, headers: { "x-upstream": "yes", "keep-alive": "timeout=5" } });
}

/// A stand-in for Vaultwarden's notification hub. It echoes WebSocket messages.
/// It applies the checks from the Rust mock and records received pings and pongs.
/// The `ping me` message triggers a ping.
/// A query containing `refuse` returns the hub's own 401 response.
function hub(vault: Vault, request: Request, bun: Server<undefined>): Response | undefined {
  const headers = request.headers;
  vault.calls.push(`hub key ${headers.get("sec-websocket-key")}`);
  // RFC 6455 section 4.2.1 and tungstenite accept `upgrade` in `Connection`, case-insensitively.
  const valid =
    headers.get("upgrade") === "websocket" &&
    (headers.get("connection") ?? "").split(",").some((token) => token.trim().toLowerCase() === "upgrade") &&
    headers.has("sec-websocket-key") &&
    !headers.has("te");
  if (!valid) return new Response(JSON.stringify([...headers]), { status: 400 });
  if (new URL(request.url).search.includes("refuse")) {
    return new Response("no token", { status: 401, headers: { "www-authenticate": 'Bearer realm="vault"', "x-reason": "expired" } });
  }
  return bun.upgrade(request, { data: undefined }) ? undefined : new Response("no upgrade", { status: 400 });
}

function vaultwarden(users: Record<string, unknown>[] = []): Fake {
  const vault: Vault = { users, calls: [], session: 0, flood: { left: 0, stalled: false } };
  const listener = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, srv) {
      const path = new URL(request.url).pathname;
      if (path === "/vault/admin" && request.method === "POST") return login(vault, request);
      if (path === "/vault/admin/users" && request.method === "GET") {
        if (!signedIn(vault, request)) return new Response(null, { status: 401 });
        return Response.json(vault.users.filter((user) => user["hidden"] === undefined));
      }
      if (path === "/vault/notifications/hub" && request.method === "GET") return hub(vault, request, srv);
      if (path === "/vault/api/accounts/profile") {
        return Response.json({ message: "invalid token" }, { status: 401, headers: { "www-authenticate": "Bearer" } });
      }
      return echo(request);
    },
    websocket: {
      message(ws, message) {
        if (message === "bye") ws.close(4001, "bye");
        else if (message === "drop") ws.terminate();
        else if (message === "ping me") ws.ping("vw");
        else if (message === "flood") {
          vault.flood.left = FLOOD_COUNT;
          flood(vault, ws);
        } else ws.send(message);
      },
      drain(ws) {
        flood(vault, ws);
      },
      ping(_ws, data) {
        vault.calls.push(`hub ping ${data.toString()}`);
      },
      pong(_ws, data) {
        vault.calls.push(`hub pong ${data.toString()}`);
      },
      close(_ws, code) {
        vault.calls.push(`hub closed ${code}`);
      },
    },
  });
  return { url: `http://127.0.0.1:${listener.port}/vault`, vault, listener };
}

function vaultConfig(url: string | undefined, token: string): Config {
  const config = Config.default();
  config.vault = { url, adminPassword: new Secret(token) };
  return config;
}

function state(url: string | undefined, token = TOKEN): AppState {
  return testState([], { config: vaultConfig(url, token) });
}

/// The Rust tests' `with_actor` layer: `x-test-actor: user:<email> <roles…>` or `key <scopes…>`.
function actorFrom(spec: string): Actor {
  const [kind = "", ...roles] = spec.split(" ");
  const colon = kind.indexOf(":");
  if (colon !== -1 && kind.slice(0, colon) === "user") {
    return Actor.user({ id: NIL_UUID, email: kind.slice(colon + 1), roles });
  }
  return Actor.apiKey({ key_id: NIL_UUID, owner: NIL_UUID, scopes: roles });
}

/// What the listener's layers would add to a `101` (core's `upgradeHeaders`), as the hostnames front does.
const UPGRADE_HEADERS = { "x-omz-public-url": "https://work.example.com" };

interface Proxied {
  port: number;
  stop(): void;
}

/// Runs the proxy behind core's listener, including its WebSocket handler.
/// The listener env supplies `server`, `peer` and `upgradeHeaders`.
///
/// The test app installs `onError` and reads `x-test-actor` to set the actor.
/// It reads the peer from the listener env, as `with_actor` did.
async function serve(appState: AppState, withActor: boolean): Promise<Proxied> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.use("*", async (c, next) => {
    c.set("peer", (c.env as ServeEnv).peer);
    const spec = c.req.header("x-test-actor");
    if (withActor && spec !== undefined) c.set("actor", actorFrom(spec));
    await next();
  });
  app.route("/", routes(appState));
  const handle = new Handle();
  const served = serveOn(SocketAddr.of("127.0.0.1", 0), app, { handle, upgradeHeaders: () => UPGRADE_HEADERS });
  const addr = await Promise.race([handle.listening(), served.then(() => Promise.reject(new Error("ended")))]);
  return { port: addr.port, stop: () => handle.shutdown() };
}

interface Running {
  base: string;
  fake: Fake;
  stop(): void;
}

async function server(users: Record<string, unknown>[] = []): Promise<Running> {
  const fake = vaultwarden(users);
  const proxied = await serve(state(fake.url), true);
  return {
    base: `http://127.0.0.1:${proxied.port}`,
    fake,
    stop() {
      proxied.stop();
      void fake.listener.stop(true);
    },
  };
}

async function call(url: string, init: RequestInit = {}, actor?: string): Promise<{ status: number; body: any }> {
  const headers = new Headers(init.headers);
  if (actor !== undefined) headers.set("x-test-actor", actor);
  const response = await fetch(url, { ...init, headers });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

function get(base: string, path: string, actor?: string): Promise<{ status: number; body: any }> {
  return call(`${base}${path}`, {}, actor);
}

function header(echoed: any, name: string): string | undefined {
  const values = echoed?.headers?.[name] as string[] | undefined;
  if (values === undefined) return undefined;
  expect(values.length).toBe(1);
  return values[0];
}

// Raw HTTP and WebSocket clients, for what fetch cannot send or see

/// A socket with a byte buffer to read from.
class Raw {
  readonly socket: net.Socket;
  #buffer = Buffer.alloc(0);
  #ended = false;
  #wake: (() => void) | undefined;

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      this.#wake?.();
    });
    socket.on("close", () => {
      this.#ended = true;
      this.#wake?.();
    });
    socket.on("error", () => {});
  }

  static connect(port: number): Promise<Raw> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => resolve(new Raw(socket)));
      socket.once("error", reject);
    });
  }

  write(data: string | Uint8Array): void {
    this.socket.write(data);
  }

  /// Waits until `ready` finds what it needs in the buffer, then consumes that many bytes.
  async take(ready: (buffer: Buffer) => number | undefined, timeoutMs = 5000): Promise<Buffer> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const n = ready(this.#buffer);
      if (n !== undefined) {
        const out = this.#buffer.subarray(0, n);
        this.#buffer = this.#buffer.subarray(n);
        return out;
      }
      if (this.#ended) throw new Error(`connection closed with ${this.#buffer.length} unread bytes`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("timed out");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.#wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  }

  async head(): Promise<string> {
    const bytes = await this.take((b) => {
      const at = b.indexOf("\r\n\r\n");
      return at === -1 ? undefined : at + 4;
    });
    return bytes.toString("latin1");
  }

  /// One unmasked frame from the server: opcode and payload.
  async frame(): Promise<{ opcode: number; payload: Buffer }> {
    const bytes = await this.take((b) => {
      if (b.length < 2) return undefined;
      const length = (b[1] ?? 0) & 0x7f;
      if (length >= 126) throw new Error("test frames are short");
      return b.length >= 2 + length ? 2 + length : undefined;
    });
    return { opcode: (bytes[0] ?? 0) & 0x0f, payload: bytes.subarray(2) };
  }

  /// A full HTTP/1.1 answer (Content-Length or chunked).
  async answer(): Promise<{ status: number; headers: [string, string][]; body: string }> {
    const head = await this.head();
    const [statusLine = "", ...lines] = head.trimEnd().split("\r\n");
    const headers = lines.map((line): [string, string] => {
      const at = line.indexOf(":");
      return [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()];
    });
    const length = headers.find(([name]) => name === "content-length")?.[1];
    let body = "";
    if (length !== undefined) {
      body = (await this.take((b) => (b.length >= Number(length) ? Number(length) : undefined))).toString();
    } else if (headers.some(([name, value]) => name === "transfer-encoding" && value === "chunked")) {
      for (;;) {
        const line = (await this.take((b) => (b.indexOf("\r\n") === -1 ? undefined : b.indexOf("\r\n") + 2))).toString();
        const size = Number.parseInt(line, 16);
        if (size === 0) {
          await this.take((b) => (b.indexOf("\r\n") === -1 ? undefined : b.indexOf("\r\n") + 2));
          break;
        }
        body += (await this.take((b) => (b.length >= size + 2 ? size + 2 : undefined))).subarray(0, size).toString();
      }
    }
    return { status: Number(statusLine.split(" ")[1]), headers, body };
  }

  /// Waits until the other side closed the connection.
  async closed(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.#ended) {
      if (Date.now() > deadline) throw new Error("still open");
      await Bun.sleep(10);
    }
  }

  close(): void {
    this.socket.destroy();
  }
}

/// Polls `check` until it holds.
async function eventually(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await Bun.sleep(10);
  }
}

/// A masked client frame (a fixed key keeps the test readable).
function clientFrame(opcode: number, payload: Uint8Array): Buffer {
  const key = [0x12, 0x34, 0x56, 0x78];
  const out = Buffer.alloc(6 + payload.length);
  out[0] = 0x80 | opcode;
  out[1] = 0x80 | payload.length;
  key.forEach((k, i) => (out[2 + i] = k));
  payload.forEach((b, i) => (out[6 + i] = b ^ (key[i % 4] ?? 0)));
  return out;
}

const UPGRADE =
  "GET /vault/notifications/hub?access_token=t HTTP/1.1\r\nHost: work.example.com\r\n" +
  "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nTE: trailers\r\n" +
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";

// These cases exercise the proxy through its public routes.

describe("tests", () => {
  test("proxy_keeps_the_prefix_and_swaps_credentials", async () => {
    const running = await server();
    try {
      // Raw bytes, as reqwest sent them: two Cookie lines, hop-by-hop headers fetch would not send.
      const port = Number(new URL(running.base).port);
      const raw = await Raw.connect(port);
      raw.write(
        "GET /vault/api/sync?excludeDomains=true HTTP/1.1\r\n" +
          `host: 127.0.0.1:${port}\r\n` +
          "authorization: Bearer omz_s_session\r\n" +
          "x-vault-authorization: Bearer vault-jwt\r\n" +
          "cookie: omz_session=abc; theme=dark\r\n" +
          "cookie: other=1\r\n" +
          "x-forwarded-for: 203.0.113.9\r\n" +
          "x-forwarded-host: spoofed.example\r\n" +
          "x-custom: kept\r\n" +
          "connection: keep-alive, te\r\n" +
          "te: trailers\r\n" +
          "upgrade: h2c\r\n" +
          "accept: */*\r\n\r\n",
      );
      const response = await raw.answer();
      raw.close();
      expect(response.status).toBe(201);
      expect(response.headers.find(([name]) => name === "x-upstream")?.[1]).toBe("yes");
      expect(response.headers.find(([name]) => name === "keep-alive")).toBeUndefined();
      const echoed = JSON.parse(response.body);
      const authority = running.base.replace("http://", "");
      expect(echoed.method).toBe("GET");
      expect(echoed.uri).toBe("/vault/api/sync?excludeDomains=true");
      expect(header(echoed, "authorization")).toBe("Bearer vault-jwt");
      expect(header(echoed, "x-vault-authorization")).toBeUndefined();
      expect(header(echoed, "cookie")).toBe("theme=dark; other=1");
      expect(header(echoed, "x-forwarded-for")).toBe("127.0.0.1");
      expect(header(echoed, "x-forwarded-proto")).toBe("https");
      expect(header(echoed, "x-forwarded-host")).toBe(authority);
      expect(header(echoed, "x-custom")).toBe("kept");
      for (const hop of ["connection", "te", "upgrade"]) expect(header(echoed, hop)).toBeUndefined();
      expect(header(echoed, "host")).not.toBe(authority);
    } finally {
      running.stop();
    }
  });

  test("proxy_passes_bodies_and_native_client_tokens", async () => {
    const running = await server();
    try {
      const posted = await call(`${running.base}/vault/identity/accounts/prelogin`, {
        method: "POST",
        headers: {
          authorization: "Bearer native-client-jwt",
          cookie: "omz_session=abc",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "ada@example.com" }),
      });
      const echoed = posted.body;
      expect(echoed.method).toBe("POST");
      expect(echoed.body).toBe('{"email":"ada@example.com"}');
      expect(header(echoed, "authorization")).toBe("Bearer native-client-jwt");
      expect(header(echoed, "cookie")).toBeUndefined();
      const root = await call(`${running.base}/vault`, { headers: { authorization: "Setup tok" } });
      expect(root.body.uri).toBe("/vault");
      expect(header(root.body, "authorization")).toBeUndefined();
    } finally {
      running.stop();
    }
  });

  test("proxy_hides_the_admin_pages", async () => {
    const running = await server();
    try {
      for (const path of ["/vault/admin", "/vault/admin/users", "/vault/admin/"]) {
        const { status, body } = await get(running.base, path);
        expect(status, path).toBe(404);
        expect(body.error.code).toBe("not_found");
      }
      expect(running.fake.vault.calls).toEqual([]);
      const { status, body } = await get(running.base, "/vault/administrator");
      expect([status, body.uri]).toEqual([201, "/vault/administrator"]);
    } finally {
      running.stop();
    }
  });

  test("every_spelling_of_the_admin_pages_is_hidden", async () => {
    const running = await server();
    const port = Number(new URL(running.base).port);
    // Raw requests: fetch would resolve dot segments before they reach the server.
    const send = async (method: string, path: string, body = ""): Promise<{ status: number; body: any }> => {
      const raw = await Raw.connect(port);
      try {
        const length = body === "" ? "" : `content-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n`;
        raw.write(`${method} ${path} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\n${length}\r\n${body}`);
        const answer = await raw.answer();
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(answer.body);
        } catch {
          parsed = null;
        }
        return { status: answer.status, body: parsed };
      } finally {
        raw.close();
      }
    };
    try {
      const hidden = [
        "/vault/%61dmin",
        "/vault/%61%64%6D%69%6E/users",
        "/vault/%41dmin",
        "/vault/admin%2Fusers",
        "/vault/admin%2fusers",
        "/vault/%2561dmin",
        "/vault/%252561dmin/users",
        "/vault/%25%36%31dmin",
        "/vault/ADMIN",
        "/vault/Admin/users",
        "/vault/aDmIn/",
        "/vault//admin",
        "/vault/./admin",
        "/vault/x/../admin",
        "/vault/x/..%2Fadmin",
        "/vault/%2e%2e/vault/admin",
        "/vault/x/%2E%2E/%61dmin",
      ];
      for (const path of hidden) {
        const answer = await send("GET", path);
        expect([path, answer.status, answer.body?.error?.code]).toEqual([path, 404, "not_found"]);
      }
      for (const path of ["/vault/%zz", "/vault/%61dmin%", "/vault/%ff", "/vault/%E0%A4%A", "/vault/api/%C0%AF"]) {
        const answer = await send("GET", path);
        expect([path, answer.status, answer.body?.error?.code]).toEqual([path, 400, "bad_request"]);
      }
      expect(running.fake.vault.calls).toEqual([]);
      // Other paths go upstream as the caller wrote them.
      for (const path of ["/vault/administrator", "/vault/%61pi/sync", "/vault/x/%2561dmin%25zz"]) {
        const answer = await send("GET", path);
        expect([path, answer.status, answer.body?.uri]).toEqual([path, 201, path]);
      }
    } finally {
      running.stop();
    }
  });

  test("every_spelling_of_the_registration_paths_is_checked", async () => {
    const running = await server();
    try {
      const json = JSON.stringify({ email: "ada@example.com" });
      for (const path of [
        "/vault/api/accounts/%72egister",
        "/vault/api/accounts/register%2F",
        "/vault/API/Accounts/Register",
        "/vault/identity/accounts/%2572egister/finish",
        "/vault/x/../api/accounts/register",
        "/vault//identity/accounts/register/finish",
      ]) {
        const init = { method: "POST", headers: { "content-type": "application/json" }, body: json };
        const other = await call(`${running.base}${path}`, init, "user:bo@example.com passwords:write");
        expect([path, other.status, other.body?.error?.code]).toEqual([path, 403, "vault_register_forbidden"]);
        const own = await call(`${running.base}${path}`, init, "user:ada@example.com");
        expect([path, own.status]).toEqual([path, 201]);
      }
    } finally {
      running.stop();
    }
  });

  test("only_the_owner_of_an_email_registers_it", async () => {
    const running = await server();
    try {
      // serde_json's `json!` map: keys in byte order.
      const body = { email: "ada@example.com", key: "k".repeat(4000), name: "Ada" };
      const json = JSON.stringify(body);
      const post = (path: string, payload: string, actor?: string, type = "application/json") =>
        call(`${running.base}${path}`, { method: "POST", headers: { "content-type": type }, body: payload }, actor);
      for (const path of [
        "/vault/identity/accounts/register/send-verification-email",
        "/vault/identity/accounts/register/finish",
        "/vault/api/accounts/register",
      ]) {
        for (const actor of [undefined, "user:bo@example.com passwords:write", "key passwords:write"]) {
          const answer = await post(path, json, actor);
          expect(answer.status, `${path} ${actor}`).toBe(403);
          expect(answer.body.error.code).toBe("vault_register_forbidden");
        }
        const own = await post(path, json, "user:ADA@example.com");
        expect(own.status, path).toBe(201);
        expect(own.body.body).toBe(json);
        const garbled = await post(path, "not json", "user:ada@example.com", "text/plain");
        expect(garbled.status).toBe(403);
      }
      const read = await call(`${running.base}/vault/identity/accounts/register/finish`);
      expect(read.status).toBe(201);
    } finally {
      running.stop();
    }
  });

  test("proxy_tunnels_websockets", async () => {
    const running = await server();
    try {
      // hyper spliced raw bytes; Bun speaks WebSocket on the caller's socket, so the bytes are a frame here.
      const raw = await Raw.connect(Number(new URL(running.base).port));
      raw.write(UPGRADE);
      const head = (await raw.head()).toLowerCase();
      expect(head.startsWith("http/1.1 101")).toBe(true);
      expect(head).toContain("upgrade: websocket");
      raw.write(clientFrame(0x1, new TextEncoder().encode("ping")));
      const echoed = await raw.frame();
      expect(echoed.opcode).toBe(0x1);
      expect(echoed.payload.toString()).toBe("ping");
      raw.close();
    } finally {
      running.stop();
    }
  });

  test("proxy_reports_a_missing_or_down_vault", async () => {
    const closed = await new Promise<number>((resolve) => {
      const listener = net.createServer();
      listener.listen(0, "127.0.0.1", () => {
        const port = (listener.address() as net.AddressInfo).port;
        listener.close(() => resolve(port));
      });
    });
    const cases: [string | undefined, number, string][] = [
      [undefined, 503, "vault_not_configured"],
      ["https://vault.example.com/vault", 503, "vault_not_configured"],
      [`http://127.0.0.1:${closed}/vault`, 502, "vault_unreachable"],
    ];
    for (const [url, status, code] of cases) {
      const proxied = await serve(state(url), false);
      try {
        const answer = await get(`http://127.0.0.1:${proxied.port}`, "/vault/api/config");
        expect(answer.status, String(url)).toBe(status);
        expect(answer.body.error.code, String(url)).toBe(code);
      } finally {
        proxied.stop();
      }
    }
  });

  test("proxy_maps_the_upstream_base_path", async () => {
    const fake = vaultwarden();
    try {
      const root = fake.url.replace(/\/vault$/, "");
      for (const [base, expected] of [
        [`${root}/`, "/api/x?y=1"],
        [`${root}/pw/`, "/pw/api/x?y=1"],
      ] as const) {
        const proxied = await serve(state(base), false);
        try {
          const answer = await get(`http://127.0.0.1:${proxied.port}`, "/vault/api/x?y=1");
          expect(answer.body.uri, base).toBe(expected);
        } finally {
          proxied.stop();
        }
      }
    } finally {
      void fake.listener.stop(true);
    }
  });
});

// Checks of what replaces hyper: request bytes, answer framing, timeouts, the WebSocket relay, the Rust parsers

/// A Vaultwarden that records each raw request and answers it with `answer(target)` (then closes when told to).
function rawVault(answer: (target: string) => { bytes: string | Uint8Array; close?: boolean }): {
  url: string;
  requests: string[];
  stop(): void;
} {
  const requests: string[] = [];
  const listener = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end === -1) return;
        const head = buffer.subarray(0, end + 4).toString("latin1");
        const length = /\r\ncontent-length: *([0-9]+)/i.exec(head)?.[1];
        const chunked = /\r\ntransfer-encoding: *chunked/i.test(head);
        let total = end + 4;
        if (length !== undefined) total += Number(length);
        else if (chunked) {
          const last = buffer.indexOf("\r\n0\r\n\r\n", end);
          if (last === -1) return;
          total = last + 7;
        }
        if (buffer.length < total) return;
        requests.push(buffer.subarray(0, total).toString("latin1"));
        buffer = buffer.subarray(total);
        const target = head.split(" ")[1] ?? "";
        const reply = answer(target);
        socket.write(reply.bytes);
        if (reply.close === true) socket.end();
      }
    });
    socket.on("error", () => {});
  });
  listener.listen(0, "127.0.0.1");
  const port = (listener.address() as net.AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/vault`, requests, stop: () => listener.close() };
}

/// A raw request with its chunked body decoded and shown in brackets.
function dechunked(request: string): string {
  return request.replace(/\r\n\r\n([\s\S]*)$/, (_, body: string) => {
    let out = "";
    for (let rest = body; ; ) {
      const at = rest.indexOf("\r\n");
      const size = Number.parseInt(rest.slice(0, at), 16);
      if (size === 0) return `\r\n\r\n[${out}]`;
      out += rest.slice(at + 2, at + 2 + size);
      rest = rest.slice(at + 4 + size);
    }
  });
}

/// `Upstream::parse` as `[authority, base_path]`, or the error variant.
function parsedUpstream(url: string | undefined): string[] | string {
  try {
    const upstream = Upstream.parse(url);
    return [upstream.authority, upstream.basePath];
  } catch (error) {
    return (error as ProxyErrorClass).kind;
  }
}

/// `Upstream::target` for `uri` under `base`, or the error variant.
function upstreamTarget(base: string, uri: string): string {
  try {
    return Upstream.parse(base).target(uri);
  } catch (error) {
    return (error as ProxyErrorClass).kind;
  }
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe("port", () => {
  test("requests_go_out_exactly_as_built", async () => {
    const vault = rawVault(() => ({ bytes: "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok" }));
    const proxied = await serve(state(vault.url), true);
    try {
      const raw = await Raw.connect(proxied.port);
      const host = `127.0.0.1:${proxied.port}`;
      raw.write(`GET /vault/api/x?a=%20b HTTP/1.1\r\nHost: ${host}\r\nX-One: 1\r\n\r\n`);
      expect((await raw.answer()).body).toBe("ok");
      raw.write(`POST /vault/api/sized HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 5\r\n\r\nhello`);
      expect((await raw.answer()).status).toBe(200);
      raw.write(`POST /vault/api/stream HTTP/1.1\r\nHost: ${host}\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n`);
      expect((await raw.answer()).status).toBe(200);
      raw.write(`GET /vault/api/get-with-body HTTP/1.1\r\nHost: ${host}\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n`);
      expect((await raw.answer()).status).toBe(200);
      raw.close();
      // WebSocket requests use one proxykit exchange.
      // The test checks its built headers, including the caller's own key.
      const upgrade = await Raw.connect(proxied.port);
      upgrade.write(UPGRADE);
      expect((await upgrade.answer()).body).toBe("ok");
      upgrade.close();
      const authority = vault.url.replace("http://", "").replace("/vault", "");
      // Expected order follows Bun's header order plus the forwarded headers.
      // Hyper's raw connection sent no Accept or Connection header of its own.
      const forwarded = `x-forwarded-proto: https\r\nx-forwarded-host: ${host}\r\nx-forwarded-for: 127.0.0.1\r\n`;
      // Chunk boundaries are Bun's to choose; the chunked body is compared decoded.
      expect(vault.requests.length).toBe(5);
      expect(vault.requests[0]).toBe(`GET /vault/api/x?a=%20b HTTP/1.1\r\nhost: ${authority}\r\nx-one: 1\r\n${forwarded}\r\n`);
      expect(vault.requests[1]).toBe(
        `POST /vault/api/sized HTTP/1.1\r\ncontent-length: 5\r\nhost: ${authority}\r\n${forwarded}\r\nhello`,
      );
      expect(dechunked(vault.requests[2] ?? "")).toBe(
        `POST /vault/api/stream HTTP/1.1\r\nhost: ${authority}\r\n${forwarded}transfer-encoding: chunked\r\n\r\n[abcde]`,
      );
      // hyper sent no body of unknown size on a GET (`Client::set_length`).
      expect(vault.requests[3]).toBe(`GET /vault/api/get-with-body HTTP/1.1\r\nhost: ${authority}\r\n${forwarded}\r\n`);
      expect(vault.requests[4]).toBe(
        `GET /vault/notifications/hub?access_token=t HTTP/1.1\r\nhost: ${authority}\r\n` +
          "sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\nupgrade: websocket\r\n" +
          "connection: upgrade\r\nx-forwarded-proto: https\r\nx-forwarded-host: work.example.com\r\nx-forwarded-for: 127.0.0.1\r\n\r\n",
      );
    } finally {
      proxied.stop();
      vault.stop();
    }
  });

  test("answers_stream_back_in_every_framing_and_redirects_are_not_followed", async () => {
    const answers: Record<string, { bytes: string; close?: boolean }> = {
      "/vault/chunked": {
        bytes: "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nX-A: 1\r\n\r\n5\r\nhello\r\n6;ext=1\r\n world\r\n0\r\nX-Trailer: t\r\n\r\n",
      },
      "/vault/close": { bytes: "HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\nuntil close", close: true },
      "/vault/informational": { bytes: "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 202 Accepted\r\nContent-Length: 2\r\n\r\nok" },
      "/vault/redirect": { bytes: "HTTP/1.1 302 Found\r\nLocation: /vault/elsewhere\r\nContent-Length: 0\r\n\r\n" },
      "/vault/empty": { bytes: "HTTP/1.1 204 No Content\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\n\r\n" },
      "/vault/head": { bytes: "HTTP/1.1 200 OK\r\nContent-Length: 42\r\n\r\n" },
    };
    const vault = rawVault((target) => answers[target] ?? { bytes: "HTTP/1.1 500 Nope\r\nContent-Length: 0\r\n\r\n" });
    const proxied = await serve(state(vault.url), true);
    const base = `http://127.0.0.1:${proxied.port}`;
    try {
      const chunked = await fetch(`${base}/vault/chunked`);
      expect([chunked.status, chunked.headers.get("x-a"), await chunked.text()]).toEqual([200, "1", "hello world"]);
      const closed = await fetch(`${base}/vault/close`);
      expect([closed.status, await closed.text()]).toEqual([200, "until close"]);
      const informational = await fetch(`${base}/vault/informational`);
      expect([informational.status, await informational.text()]).toEqual([202, "ok"]);
      const redirect = await fetch(`${base}/vault/redirect`, { redirect: "manual" });
      expect([redirect.status, redirect.headers.get("location")]).toEqual([302, "/vault/elsewhere"]);
      const empty = await fetch(`${base}/vault/empty`);
      expect([empty.status, empty.headers.get("keep-alive")]).toEqual([204, null]);
      const head = await fetch(`${base}/vault/head`, { method: "HEAD" });
      expect([head.status, head.headers.get("content-length")]).toEqual([200, "42"]);
      expect(vault.requests.filter((r) => r.startsWith("GET /vault/elsewhere"))).toEqual([]);
    } finally {
      proxied.stop();
      vault.stop();
    }
  });

  test("a_registration_body_over_the_limit_is_refused", async () => {
    const running = await server();
    try {
      const body = JSON.stringify({ email: "ada@example.com", key: "k".repeat(64 * 1024) });
      const answer = await call(
        `${running.base}/vault/api/accounts/register`,
        { method: "POST", headers: { "content-type": "application/json" }, body },
        "user:ada@example.com",
      );
      expect(answer.status).toBe(400);
      expect(answer.body.error).toEqual({
        code: "bad_vault_request",
        message: "cannot read the request body",
        hint: "Check the request path and headers.",
      });
    } finally {
      running.stop();
    }
  });

  test("a_refused_upgrade_comes_back_as_vaultwardens_answer", async () => {
    const running = await server();
    try {
      const raw = await Raw.connect(Number(new URL(running.base).port));
      raw.write(UPGRADE.replace("Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n", ""));
      const answer = await raw.answer();
      raw.close();
      expect(answer.status).toBe(400);
      expect(JSON.parse(answer.body)).toContainEqual(["connection", "upgrade"]);
      // A handshake Vaultwarden refuses: its own status, headers and body come back.
      const denied = await Raw.connect(Number(new URL(running.base).port));
      denied.write(UPGRADE.replace("access_token=t", "refuse"));
      const refusal = await denied.answer();
      denied.close();
      expect([refusal.status, refusal.body]).toEqual([401, "no token"]);
      expect(refusal.headers.filter(([name]) => name === "www-authenticate" || name === "x-reason")).toEqual([
        ["www-authenticate", 'Bearer realm="vault"'],
        ["x-reason", "expired"],
      ]);
      expect(running.fake.vault.calls).toContain("hub key dGhlIHNhbXBsZSBub25jZQ==");
      // An upgrade with a body (not a handshake Vaultwarden takes): the body goes out framed as hyper framed it,
      // and the answer comes back as it came.
      const port = Number(new URL(running.base).port);
      const posted = await Raw.connect(port);
      posted.write(
        `POST /vault/api/x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          "Transfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n",
      );
      const echoed = await posted.answer();
      posted.close();
      const body = JSON.parse(echoed.body);
      expect([echoed.status, body.method, body.body]).toEqual([201, "POST", "abcde"]);
      expect([header(body, "upgrade"), header(body, "connection"), header(body, "transfer-encoding")]).toEqual([
        "websocket",
        "upgrade",
        "chunked",
      ]);
      expect(echoed.headers.find(([name]) => name === "x-upstream")?.[1]).toBe("yes");
      expect(echoed.headers.find(([name]) => name === "keep-alive")).toBeUndefined();
    } finally {
      running.stop();
    }
  });

  test("an_upgrade_to_a_vault_that_is_down_is_a_502", async () => {
    const closed = await new Promise<number>((resolve) => {
      const listener = net.createServer();
      listener.listen(0, "127.0.0.1", () => {
        const port = (listener.address() as net.AddressInfo).port;
        listener.close(() => resolve(port));
      });
    });
    const proxied = await serve(state(`http://127.0.0.1:${closed}/vault`), false);
    try {
      const raw = await Raw.connect(proxied.port);
      raw.write(UPGRADE);
      const answer = await raw.answer();
      raw.close();
      expect([answer.status, JSON.parse(answer.body).error]).toEqual([
        502,
        {
          code: "vault_unreachable",
          message: `cannot connect to Vaultwarden at 127.0.0.1:${closed}`,
          hint: "Check that the Vaultwarden container runs.",
        },
      ]);
    } finally {
      proxied.stop();
    }
  });

  test("the_tunnel_relays_binary_messages_and_close_codes", async () => {
    const running = await server();
    try {
      const raw = await Raw.connect(Number(new URL(running.base).port));
      raw.write(UPGRADE);
      const head = (await raw.head()).toLowerCase();
      expect(head.startsWith("http/1.1 101")).toBe(true);
      // What the layers around the router put on every answer (core's `upgradeHeaders`).
      expect(head).toContain("x-omz-version: ");
      expect(head).toContain("x-omz-public-url: https://work.example.com\r\n");
      // The caller's own key went to Vaultwarden (its accept value is the one Bun computes from that key).
      expect(running.fake.vault.calls).toContain("hub key dGhlIHNhbXBsZSBub25jZQ==");
      raw.write(clientFrame(0x2, new Uint8Array([0, 1, 2, 255])));
      const binary = await raw.frame();
      expect([binary.opcode, [...binary.payload]]).toEqual([0x2, [0, 1, 2, 255]]);
      raw.write(clientFrame(0x9, new TextEncoder().encode("hi")));
      const pong = await raw.frame();
      expect([pong.opcode, pong.payload.toString()]).toEqual([0xa, "hi"]);
      raw.write(clientFrame(0x1, new TextEncoder().encode("bye")));
      const close = await raw.frame();
      expect(close.opcode).toBe(0x8);
      expect([close.payload.readUInt16BE(0), close.payload.subarray(2).toString()]).toEqual([4001, "bye"]);
      raw.close();
    } finally {
      running.stop();
    }
  });

  test("only_vault_and_the_paths_below_it_are_proxied", async () => {
    const running = await server();
    try {
      for (const path of ["/vault/", "/vaultx", "/%76ault/x", "/vault%2Fx"]) {
        const answer = await fetch(`${running.base}${path}`);
        expect([path, answer.status, answer.headers.get("x-upstream")]).toEqual([path, 404, null]);
      }
      const below = await get(running.base, "/vault/x%2Fy");
      expect([below.status, below.body.uri]).toEqual([201, "/vault/x%2Fy"]);
    } finally {
      running.stop();
    }
  });

  test("large_bodies_stream_both_ways", async () => {
    const running = await server();
    try {
      const big = "x".repeat(3 * 1024 * 1024);
      const answer = await call(`${running.base}/vault/api/attachments`, { method: "POST", body: big });
      expect(answer.status).toBe(201);
      expect(answer.body.body.length).toBe(big.length);
      const streamed = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 64; i += 1) controller.enqueue(new Uint8Array(32 * 1024).fill(0x61));
          controller.close();
        },
      });
      const chunked = await call(`${running.base}/vault/api/attachments`, { method: "PUT", body: streamed });
      expect([chunked.status, chunked.body.body.length, header(chunked.body, "transfer-encoding")]).toEqual([
        201,
        64 * 32 * 1024,
        "chunked",
      ]);
    } finally {
      running.stop();
    }
  });

  test("a_caller_that_goes_away_drops_the_vault_connection", async () => {
    // This Vaultwarden never answers on `/vault/hold` or the hub.
    // It sends half a chunked body on `/vault/half`.
    // For a refused `?half` upgrade, it sends half of a chunked response and waits.
    let received = 0;
    let closed = 0;
    const listener = net.createServer((socket) => {
      socket.on("data", (chunk: Buffer) => {
        received += 1;
        const text = chunk.toString("latin1");
        if (text.startsWith("GET /vault/half ")) {
          socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n");
        } else if (text.startsWith("GET /vault/notifications/hub?half ")) {
          socket.write("HTTP/1.1 400 Bad Request\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n");
        }
      });
      socket.on("close", () => (closed += 1));
      socket.on("error", () => {});
    });
    listener.listen(0, "127.0.0.1");
    const port = (listener.address() as net.AddressInfo).port;
    const proxied = await serve(state(`http://127.0.0.1:${port}/vault`), true);
    try {
      const waiting = await Raw.connect(proxied.port);
      waiting.write("GET /vault/hold HTTP/1.1\r\nHost: h\r\n\r\n");
      await eventually(() => received === 1);
      waiting.close();
      await eventually(() => closed === 1);
      const reading = await Raw.connect(proxied.port);
      reading.write("GET /vault/half HTTP/1.1\r\nHost: h\r\n\r\n");
      expect((await reading.head()).startsWith("HTTP/1.1 200")).toBe(true);
      reading.close();
      await eventually(() => closed === 2);
      // The same for a WebSocket upgrade, before Vaultwarden answers and while its refusal streams.
      const upgrading = await Raw.connect(proxied.port);
      upgrading.write(UPGRADE);
      await eventually(() => received === 3);
      upgrading.close();
      await eventually(() => closed === 3);
      const refused = await Raw.connect(proxied.port);
      refused.write(UPGRADE.replace("hub?access_token=t", "hub?half"));
      expect((await refused.head()).startsWith("HTTP/1.1 400")).toBe(true);
      refused.close();
      await eventually(() => closed === 4);
    } finally {
      proxied.stop();
      listener.close();
    }
  });

  test("the_tunnel_closes_each_side_with_the_other", async () => {
    const running = await server();
    const open = async () => {
      const raw = await Raw.connect(Number(new URL(running.base).port));
      raw.write(UPGRADE);
      expect((await raw.head()).startsWith("HTTP/1.1 101")).toBe(true);
      return raw;
    };
    const closes = () => running.fake.vault.calls.filter((entry) => entry.startsWith("hub closed"));
    try {
      const clean = await open();
      clean.write(clientFrame(0x8, new Uint8Array([0x03, 0xe8])));
      const reply = await clean.frame();
      expect([reply.opcode, reply.payload.readUInt16BE(0)]).toEqual([0x8, 1000]);
      await eventually(() => closes().length === 1);
      expect(closes()).toEqual(["hub closed 1000"]);
      clean.close();
      const dropped = await open();
      dropped.close();
      await eventually(() => closes().length === 2);
      const cut = await open();
      cut.write(clientFrame(0x1, new TextEncoder().encode("drop")));
      await cut.closed();
    } finally {
      running.stop();
    }
  });

  test("the_rust_parsers_and_rules", () => {
    expect(parsedUpstream(undefined)).toBe("NotConfigured");
    expect(parsedUpstream("https://vault.example.com/vault")).toBe("BadUpstream");
    expect(parsedUpstream("localhost:8080")).toBe("BadUpstream");
    expect(parsedUpstream("/vault")).toBe("BadUpstream");
    // EDGE U-1: `URL` reads `http:///vault` as host `vault` (`http::Uri` refused it: `Uri`).
    expect(parsedUpstream("http:///vault")).toEqual(["vault", ""]);
    expect(parsedUpstream("http://a b/vault")).toBe("Uri");
    expect(parsedUpstream("")).toBe("Uri");
    // EDGE U-2: the host in lower case (`http::Uri` kept `Vault:8080`); the scheme's case never mattered.
    expect(parsedUpstream("HTTP://Vault:8080")).toEqual(["vault:8080", ""]);
    // EDGE U-3: a user name is dropped and a port above 65535 refused (Rust kept both and could not connect).
    expect(parsedUpstream("http://user@h:1/")).toEqual(["h:1", ""]);
    expect(parsedUpstream("http://h:99999/")).toBe("Uri");
    expect(parsedUpstream("http://127.0.0.1:8222/vault/?x=1")).toEqual(["127.0.0.1:8222", "/vault"]);
    // The port as written, the default one too, and none when none was written.
    expect(parsedUpstream("http://[::1]:80//")).toEqual(["[::1]:80", ""]);
    expect(parsedUpstream("http://vaultwarden:80")).toEqual(["vaultwarden:80", ""]);
    expect(parsedUpstream("http://vaultwarden/vault")).toEqual(["vaultwarden", "/vault"]);
    expect(upstreamTarget("http://h:1/vault", "/vault")).toBe("/vault");
    expect(upstreamTarget("http://h:1/", "/vault/api?x=1")).toBe("/api?x=1");
    expect(upstreamTarget("http://h:1/pw", "/vault?")).toBe("/pw?");
    expect(upstreamTarget("http://h:1", "/vault")).toBe("Uri");
    expect(upstreamTarget("http://h:1", "/vault?a")).toBe("Uri");

    expect(gate("GET", "/vault/admin")).toBe(Gate.Hidden);
    expect(gate("POST", "/vault/admin/x")).toBe(Gate.Hidden);
    expect(gate("GET", "/vault/administrator")).toBe(Gate.Forward);
    expect(gate("POST", "/vault/identity/accounts/register/finish")).toBe(Gate.Registration);
    expect(gate("POST", "/vault/api/accounts/register")).toBe(Gate.Registration);
    expect(gate("GET", "/vault/api/accounts/register")).toBe(Gate.Forward);
    expect(gate("post", "/vault/api/accounts/register")).toBe(Gate.Forward);
    expect(judgedPath("/vault/%2561dmin")).toBe("/vault/admin");
    expect(judgedPath("/vault/A/./b/../%43")).toBe("/vault/a/c");
    expect(judgedPath("/vault/%zz")).toBeUndefined();

    expect(withoutSessionCookie("omz_session=abc; theme=dark; ; flag; omz_session =x;other=1")).toBe(
      "theme=dark; flag; other=1",
    );
    expect(withoutSessionCookie("omz_session=abc")).toBe("");
    expect(isServerCredential("authorization", "Bearer omz_k_1")).toBe(true);
    expect(isServerCredential("authorization", "Setup tok")).toBe(true);
    expect(isServerCredential("authorization", "Bearer jwt")).toBe(false);
    expect(isServerCredential("x-vault-authorization", "Bearer omz_k_1")).toBe(false);
    // The server reads `Bearer  omz_…` as its own credential too (it trims after `Bearer `).
    expect(isServerCredential("authorization", "Bearer  omz_s_1")).toBe(true);
    expect(isServerCredential("authorization", "Bearer \tomz_s_1")).toBe(true);
    expect(isServerCredential("authorization", "Bearer\tomz_s_1")).toBe(false);
    expect(withoutServerCredentials("Bearer jwt")).toBe("Bearer jwt");
    expect(withoutServerCredentials("Digest a=1,b=2")).toBe("Digest a=1,b=2");
    expect(withoutServerCredentials("Bearer omz_s_1")).toBeUndefined();
    expect(withoutServerCredentials("Bearer jwt, Bearer omz_s_1")).toBe("Bearer jwt");
    expect(withoutServerCredentials("Setup tok,Bearer jwt, Basic x")).toBe("Bearer jwt, Basic x");

    const ada = Actor.user({ id: NIL_UUID, email: " Ada@Example.com ", roles: [] });
    expect(mayRegister(ada, utf8('{"email":"ada@example.com\\u00a0","x":[1,{"email":2}]}'))).toBe(true);
    expect(mayRegister(ada, utf8('["ada@example.com"]'))).toBe(true);
    expect(mayRegister(ada, utf8('["ada@example.com", 1]'))).toBe(false);
    expect(mayRegister(ada, utf8('{"email":"ada@example.com","email":"ada@example.com"}'))).toBe(false);
    expect(mayRegister(ada, utf8('{"email":null}'))).toBe(false);
    expect(mayRegister(ada, utf8('\ufeff{"email":"ada@example.com"}'))).toBe(false);
    expect(mayRegister(ada, utf8('{"email":"ADA@EXAMPLE.COM"}'))).toBe(true);
    expect(mayRegister(ada, utf8('{"email":"\u00c0da@example.com"}'))).toBe(false);
    expect(mayRegister(Actor.localRoot(), utf8('{"email":"ada@example.com"}'))).toBe(false);
    // Case is ignored for ASCII letters only, as `eq_ignore_ascii_case`.
    const accented = Actor.user({ id: NIL_UUID, email: "\u00e0da@example.com", roles: [] });
    expect(mayRegister(accented, utf8('{"email":"\u00c0da@example.com"}'))).toBe(false);
    expect(mayRegister(accented, utf8('{"email":"\u00e0DA@example.com"}'))).toBe(true);
    // Based on a probe of `serde_json::from_slice::<RegisterBody>` on serde_json 1.0.157.
    // The email field must be valid. Trailing whitespace is accepted.
    // A second top-level value and a byte order mark are rejected.
    // serde_json skipped ignored fields without checking them. Core's reader now refuses bad UTF-8, a lone
    // surrogate or nesting of 128 or more inside an ignored field (accepted EDGE); the registration is refused.
    const bytes = (...parts: (string | number)[]) =>
      new Uint8Array(parts.flatMap((part) => (typeof part === "number" ? [part] : [...utf8(part)])));
    const deep = `${"[".repeat(200)}${"]".repeat(200)}`;
    const register: [Uint8Array, boolean][] = [
      [bytes('{"email":"ada@example.com","x":"', 0xff, '"}'), false],
      [bytes('{"email":"ada@example.com', 0xff, '"}'), false],
      [utf8('{"email":"ada@example.com","x":"\\ud800"}'), false],
      [utf8('{"email":"ada@example.com\\ud800"}'), false],
      [utf8(`{"email":"ada@example.com","x":${deep}}`), false],
      [utf8('{"email":"ada@example.com"} \n'), true],
      [utf8('{"x":[{"email":"b"}],"email":"ada@example.com"}'), true],
      [utf8('{"Email":"ada@example.com"}'), false],
      [utf8('"ada@example.com"'), false],
      [utf8("[]"), false],
      [utf8('{"email":1}'), false],
      [utf8('{"email":"ada@example.com"'), false],
      [utf8(""), false],
    ];
    for (const [body, expected] of register) {
      const text = new TextDecoder().decode(body);
      expect([text, mayRegister(ada, body)]).toEqual([text, expected]);
    }

    const headers = new Headers([
      ["upgrade", "WebSocket"],
      ["connection", "Upgrade"],
      ["te", "trailers"],
      ["authorization", "Bearer omz_s_x"],
      ["x-forwarded-for", "203.0.113.9"],
      ["cookie", "a=1; omz_session=s"],
    ]);
    expect(upstreamHeaders(headers, "work.example.com", "::ffff:127.0.0.1", "127.0.0.1:8222")).toEqual([
      ["upgrade", "WebSocket"],
      ["cookie", "a=1"],
      ["connection", "upgrade"],
      ["host", "127.0.0.1:8222"],
      ["x-forwarded-proto", "https"],
      ["x-forwarded-host", "work.example.com"],
      ["x-forwarded-for", "::ffff:127.0.0.1"],
    ]);
  });

  test("server_credentials_never_reach_vaultwarden", async () => {
    const running = await server();
    try {
      const port = Number(new URL(running.base).port);
      // Bun joins repeated lines into one value; hyper kept them apart and dropped the line with the credential.
      const cases: [string, string | undefined][] = [
        ["authorization: Bearer vault-jwt\r\nauthorization: Bearer omz_s_session\r\n", "Bearer vault-jwt"],
        ["authorization: Bearer omz_k_key\r\nauthorization: Bearer vault-jwt\r\n", "Bearer vault-jwt"],
        ["authorization: Bearer vault-jwt, Setup tok\r\n", "Bearer vault-jwt"],
        // The server reads this as its session too (it trims after `Bearer `); Rust passed it on.
        ["authorization: Bearer  omz_s_session\r\n", undefined],
        // The app's Vaultwarden header never carries a server credential on either.
        ["authorization: Basic dTpw\r\nx-vault-authorization: Bearer omz_s_session\r\n", undefined],
        ["x-vault-authorization: Bearer vault-jwt\r\nauthorization: Bearer omz_s_session\r\n", "Bearer vault-jwt"],
        ["authorization: Bearer native-jwt\r\n", "Bearer native-jwt"],
      ];
      for (const [lines, expected] of cases) {
        const raw = await Raw.connect(port);
        raw.write(`GET /vault/api/sync HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\n${lines}\r\n`);
        const answer = await raw.answer();
        raw.close();
        const echoed = JSON.parse(answer.body);
        expect([lines, header(echoed, "authorization")]).toEqual([lines, expected]);
        expect(header(echoed, "x-vault-authorization")).toBeUndefined();
      }
    } finally {
      running.stop();
    }
  });

  test("pings_and_pongs_pass_both_ways", async () => {
    const running = await server();
    try {
      const raw = await Raw.connect(Number(new URL(running.base).port));
      raw.write(UPGRADE);
      expect((await raw.head()).startsWith("HTTP/1.1 101")).toBe(true);
      // Vaultwarden's ping reaches the caller, whose pong goes back, as over the spliced stream.
      raw.write(clientFrame(0x1, utf8("ping me")));
      const ping = await raw.frame();
      expect([ping.opcode, ping.payload.toString()]).toEqual([0x9, "vw"]);
      raw.write(clientFrame(0xa, utf8("vw")));
      // The caller's ping is answered once (by Bun) and reaches Vaultwarden, whose own pong stops at the tunnel.
      raw.write(clientFrame(0x9, utf8("hi")));
      const pong = await raw.frame();
      expect([pong.opcode, pong.payload.toString()]).toEqual([0xa, "hi"]);
      await eventually(() => running.fake.vault.calls.includes("hub ping hi"));
      raw.write(clientFrame(0x1, utf8("after")));
      const echoed = await raw.frame();
      expect([echoed.opcode, echoed.payload.toString()]).toEqual([0x1, "after"]);
      expect(running.fake.vault.calls.filter((entry) => entry.startsWith("hub p"))).toEqual(["hub pong vw", "hub ping hi"]);
      raw.close();
    } finally {
      running.stop();
    }
  });

  test("a_host_that_is_no_origin_still_gets_its_tunnel", async () => {
    // Bun keeps the bare path as the request URL then; the tunnel must neither fail nor leave Vaultwarden open.
    const running = await server();
    try {
      const raw = await Raw.connect(Number(new URL(running.base).port));
      raw.write(UPGRADE.replace("Host: work.example.com", "Host: a/b"));
      expect((await raw.head()).startsWith("HTTP/1.1 101")).toBe(true);
      raw.write(clientFrame(0x1, utf8("still")));
      const echoed = await raw.frame();
      expect([echoed.opcode, echoed.payload.toString()]).toEqual([0x1, "still"]);
      raw.close();
      await eventually(() => running.fake.vault.calls.some((entry) => entry.startsWith("hub closed")));
    } finally {
      running.stop();
    }
  });

  test("a_tunnel_that_cannot_start_drops_the_vault_connection", async () => {
    const fake = vaultwarden();
    try {
      // No Bun server to upgrade with (an in-process call): Vaultwarden already switched, so its side must close.
      const app = new Hono<OmzEnv>();
      app.onError(onError);
      app.route("/", routes(state(fake.url)));
      const answer = await app.request("/vault/notifications/hub", {
        headers: {
          upgrade: "websocket",
          connection: "upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      expect(answer.status).toBe(502);
      expect(((await answer.json()) as any).error.code).toBe("vault_unreachable");
      await eventually(() => fake.vault.calls.some((entry) => entry.startsWith("hub closed")));
    } finally {
      void fake.listener.stop(true);
    }
  });

  test("a_slow_caller_slows_vaultwarden_down_and_loses_nothing", async () => {
    const running = await server();
    const counter = new FrameCounter();
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const opened = net.connect(Number(new URL(running.base).port), "127.0.0.1", () => resolve(opened));
      opened.once("error", reject);
    });
    try {
      socket.on("error", () => {});
      const upgraded = Promise.withResolvers<void>();
      let head: Buffer | undefined = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        if (head === undefined) {
          counter.push(chunk);
          return;
        }
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end === -1) return;
        const rest = head.subarray(end + 4);
        head = undefined;
        socket.pause();
        counter.push(rest);
        upgraded.resolve();
      });
      socket.write(UPGRADE);
      await upgraded.promise;
      // The caller stops reading while Vaultwarden floods it.
      // The tunnel must stop reading Vaultwarden so its sends back up.
      // Most flood messages remain unsent instead of accumulating in server memory.
      socket.write(clientFrame(0x1, utf8("flood")));
      await eventually(() => running.fake.vault.flood.stalled, 10_000);
      await Bun.sleep(500);
      expect(running.fake.vault.flood.left).toBeGreaterThan(FLOOD_COUNT / 4);
      socket.resume();
      await eventually(() => counter.sizes.length >= FLOOD_COUNT, 30_000);
      expect(counter.sizes).toEqual(Array.from({ length: FLOOD_COUNT }, () => FLOOD_SIZE));
      expect(running.fake.vault.flood.left).toBe(0);
    } finally {
      socket.destroy();
      running.stop();
    }
  });

  test("malformed_answers_are_cut_off_or_refused", async () => {
    // node:http uses llhttp to parse Vaultwarden's answer; Rust used hyper with httparse.
    // The cases cover framing differences between those parsers.
    // `cut` marks a body that ends early; `502` marks a response rejected before its head goes out.
    const trailers = (lines: string[]) => chunkedAnswer(`2\r\nok\r\n0\r\n${lines.map((line) => `${line}\r\n`).join("")}\r\n`);
    const cases: [string, { bytes: string; close?: boolean }, string][] = [
      ["fine", chunkedAnswer("2\r\nok\r\n0\r\n\r\n"), "200 ok"],
      ["bare-lf-size", chunkedAnswer("2\nok\r\n0\r\n\r\n"), "cut"],
      ["bare-lf-data", chunkedAnswer("2\r\nok\n0\r\n\r\n"), "cut"],
      ["longer-than-said", chunkedAnswer("2\r\nokay\r\n0\r\n\r\n"), "cut"],
      ["negative", chunkedAnswer("-2\r\nok\r\n0\r\n\r\n"), "cut"],
      ["no-digits", chunkedAnswer(";x\r\nok\r\n0\r\n\r\n"), "cut"],
      ["blank-then-digit", chunkedAnswer("2 2\r\nok\r\n0\r\n\r\n"), "cut"],
      ["cr-in-extension", chunkedAnswer("2;a\rb\r\nok\r\n0\r\n\r\n"), "cut"],
      ["trailer-not-a-header", trailers(["not a header"]), "cut"],
      ["trailer-bare-lf", chunkedAnswer("2\r\nok\r\n0\r\nx-t: 1\n\r\n"), "cut"],
      ["extensions-16k", chunkedAnswer(`2;${"x".repeat(16_383)}\r\nok\r\n0\r\n\r\n`), "200 ok"],
      ["trailers-100", trailers(Array.from({ length: 100 }, (_, i) => `x-t${i}: 1`)), "200 ok"],
      // hyper cut these off (its 16 KiB of chunk extensions, 100 trailers, 16 KiB of trailers); llhttp has no such limits.
      ["extensions-over-16k", chunkedAnswer(`1;${"x".repeat(8_192)}\r\no\r\n1;${"x".repeat(8_192)}\r\nk\r\n0\r\n\r\n`), "200 ok"],
      ["trailers-101", trailers(Array.from({ length: 101 }, (_, i) => `x-t${i}: 1`)), "200 ok"],
      ["trailer-bytes-over-16k", trailers([`x-t: ${"a".repeat(16_375)}`]), "200 ok"],
      // hyper refused these (502): more than 100 headers, `transfer-encoding` on HTTP/1.0.
      ["headers-101", plain(`${Array.from({ length: 101 }, (_, i) => `x-h${i}: 1\r\n`).join("")}content-length: 2\r\n`), "200 ok"],
      ["http10-chunked", { bytes: "HTTP/1.0 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n" }, "200 ok"],
      // hyper read these (the coding winning over the length, agreeing lengths, bare LF line ends).
      ["chunked-and-length", plain("transfer-encoding: chunked\r\ncontent-length: 2\r\n"), "502"],
      ["length-list", plain("content-length: 2, 2\r\n"), "502"],
      ["length-twice", plain("content-length: 2\r\ncontent-length: 2\r\n"), "502"],
      ["bare-lf-head", { bytes: "HTTP/1.1 200 OK\ncontent-length: 2\n\nok" }, "502"],
      // Both refuse these.
      ["lengths-differ", plain("content-length: 2\r\ncontent-length: 3\r\n"), "502"],
      ["folded-header", plain("x-a: 1\r\n 2\r\ncontent-length: 2\r\n"), "502"],
      ["blank-before-colon", plain("x-a : 1\r\ncontent-length: 2\r\n"), "502"],
      ["status-600", { bytes: "HTTP/1.1 600 Odd\r\ncontent-length: 2\r\n\r\nok" }, "502"],
      ["no-status-line", { bytes: "ok", close: true }, "502"],
    ];
    const answers = new Map(cases.map(([name, answer]) => [`/vault/${name}`, answer]));
    const vault = rawVault((target) => answers.get(target) ?? { bytes: "HTTP/1.1 500 Nope\r\nContent-Length: 0\r\n\r\n" });
    const proxied = await serve(state(vault.url), true);
    const outcome = async (path: string): Promise<string> => {
      try {
        const answer = await fetch(`http://127.0.0.1:${proxied.port}${path}`);
        const text = await answer.text();
        if (answer.status !== 502) return `${answer.status} ${text}`;
        expect((JSON.parse(text) as any).error.code).toBe("vault_unreachable");
        return "502";
      } catch {
        return "cut";
      }
    };
    try {
      for (const [name, , expected] of cases) expect([name, await outcome(`/vault/${name}`)]).toEqual([name, expected]);
    } finally {
      proxied.stop();
      vault.stop();
    }
  });

  test("each_address_of_the_vault_host_is_tried_in_turn", async () => {
    const vault = rawVault(() => ({ bytes: "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok" }));
    const port = new URL(vault.url).port;
    const original = resolver.lookup;
    const looked: string[] = [];
    resolver.lookup = ((host: string, _options: unknown, callback: (...args: unknown[]) => void) => {
      looked.push(host);
      // `TcpStream::connect` takes the first address that answers: nothing listens on 127.0.0.2.
      const found = host === "two.test" ? ["127.0.0.2", "127.0.0.1"] : host === "none.test" ? [] : undefined;
      if (found === undefined) callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" }));
      else callback(null, found.map((address) => ({ address, family: 4 })));
    }) as typeof resolver.lookup;
    try {
      const cases: [string, string][] = [
        ["two.test", "200 ok"],
        ["none.test", "502 vault_unreachable"],
        ["gone.test", "502 vault_unreachable"],
        ["127.0.0.1", "200 ok"],
      ];
      for (const [host, expected] of cases) {
        const proxied = await serve(state(`http://${host}:${port}/vault`), false);
        try {
          const answer = await fetch(`http://127.0.0.1:${proxied.port}/vault/x`);
          const text = await answer.text();
          const shown = answer.status === 200 ? text : (JSON.parse(text) as any).error.code;
          expect([host, `${answer.status} ${shown}`]).toEqual([host, expected]);
        } finally {
          proxied.stop();
        }
      }
      expect(looked).toEqual(["two.test", "none.test", "gone.test"]);
    } finally {
      resolver.lookup = original;
      vault.stop();
    }
  });
  test("the_answer_head_must_come_in_time_but_bodies_stream_on", async () => {
    // Vaultwarden leaves `/vault/never` and the hub unanswered.
    // It answers `/vault/trickle` immediately, then sends the response body slowly.
    // It answers `/vault/upload` immediately and responds after the upload completes.
    // It switches protocols on `/vault/switch`, though that request did not ask for an upgrade.
    let closed = 0;
    const listener = net.createServer((socket) => {
      let head = Buffer.alloc(0);
      let target: string | undefined;
      let tail = "";
      socket.on("data", (chunk: Buffer) => {
        if (target === undefined) {
          head = Buffer.concat([head, chunk]);
          const end = head.indexOf("\r\n\r\n");
          if (end === -1) return;
          target = head.toString("latin1").split(" ")[1] ?? "";
          chunk = head.subarray(end + 4);
          if (target === "/vault/switch") socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n");
          if (target === "/vault/trickle" || target === "/vault/upload") {
            socket.write("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n");
          }
          if (target === "/vault/trickle") {
            let sent = 0;
            const timer = setInterval(() => {
              sent += 1;
              socket.write(sent <= 6 ? "1\r\nx\r\n" : "0\r\n\r\n");
              if (sent > 6) clearInterval(timer);
            }, 150);
            socket.once("close", () => clearInterval(timer));
          }
        }
        if (target !== "/vault/upload") return;
        tail = (tail + chunk.toString("latin1")).slice(-5);
        if (tail === "0\r\n\r\n") socket.write("4\r\ndone\r\n0\r\n\r\n");
      });
      socket.on("close", () => (closed += 1));
      socket.on("error", () => {});
    });
    listener.listen(0, "127.0.0.1");
    const port = (listener.address() as net.AddressInfo).port;
    const proxied = await serve(state(`http://127.0.0.1:${port}/vault`), true);
    const base = `http://127.0.0.1:${proxied.port}`;
    const late = { code: "vault_unreachable", message: "Vaultwarden did not answer in time", hint: "Check that the Vaultwarden container runs." };
    const saved = limits.responseMs;
    limits.responseMs = 300;
    try {
      const started = Date.now();
      const never = await call(`${base}/vault/never`);
      expect([never.status, never.body.error]).toEqual([502, late]);
      expect(Date.now() - started).toBeLessThan(3000);
      await eventually(() => closed === 1);
      // The answer head came in time: a body that takes longer streams to its end, both ways.
      const trickle = await fetch(`${base}/vault/trickle`);
      expect([trickle.status, await trickle.text()]).toEqual([200, "xxxxxx"]);
      let parts = 0;
      const slow = new ReadableStream<Uint8Array>({
        async pull(controller) {
          await Bun.sleep(150);
          parts += 1;
          if (parts > 6) controller.close();
          else controller.enqueue(utf8("y"));
        },
      });
      const upload = await fetch(`${base}/vault/upload`, { method: "POST", body: slow });
      expect([upload.status, await upload.text(), parts]).toEqual([200, "done", 7]);
      // WebSocket handshakes use the configured answer timeout.
      const raw = await Raw.connect(proxied.port);
      raw.write(UPGRADE);
      const refused = await raw.answer();
      raw.close();
      expect([refused.status, JSON.parse(refused.body).error]).toEqual([502, late]);
      // Core's client returns no response for an unsolicited 101, so the head timeout produces a 502.
      // Hyper failed that exchange immediately.
      const switched = await call(`${base}/vault/switch`);
      expect([switched.status, switched.body.error]).toEqual([502, late]);
    } finally {
      limits.responseMs = saved;
      proxied.stop();
      listener.close();
    }
  });

  test("answers_are_not_decoded_and_no_proxy_from_the_environment_is_used", async () => {
    const packed = gzipSync("hello");
    const vault = rawVault(() => ({
      bytes: Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: ${packed.length}\r\n\r\n`), packed]),
    }));
    const gzipped = await serve(state(vault.url), true);
    let proxyCalls = 0;
    const listener = net.createServer((socket) => {
      proxyCalls += 1;
      socket.destroy();
    });
    listener.listen(0, "127.0.0.1");
    const names = ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
    const saved = names.map((name) => [name, process.env[name]] as const);
    const running = await server();
    try {
      const answer = await fetch(`http://127.0.0.1:${gzipped.port}/vault/x`, { decompress: false });
      expect(answer.headers.get("content-encoding")).toBe("gzip");
      expect(Buffer.from(await answer.arrayBuffer()).equals(packed)).toBe(true);
      const at = `http://127.0.0.1:${(listener.address() as net.AddressInfo).port}`;
      for (const name of names) {
        if (name.toLowerCase() === "no_proxy") delete process.env[name];
        else process.env[name] = at;
      }
      // Raw sockets for the calls to the proxy, which a fetch from the test would send to that proxy.
      const port = Number(new URL(running.base).port);
      const direct = await Raw.connect(port);
      direct.write(`GET /vault/api/x HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\n\r\n`);
      expect((await direct.answer()).status).toBe(201);
      direct.close();
      const upgraded = await Raw.connect(port);
      upgraded.write(UPGRADE);
      expect((await upgraded.head()).startsWith("HTTP/1.1 101")).toBe(true);
      upgraded.close();
      expect(proxyCalls).toBe(0);
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      running.stop();
      gzipped.stop();
      vault.stop();
      listener.close();
    }
  });

  test("a_401_from_vaultwarden_stays_a_401", async () => {
    const running = await server();
    try {
      const answer = await fetch(`${running.base}/vault/api/accounts/profile`, { headers: { authorization: "Bearer old-jwt" } });
      expect([answer.status, answer.headers.get("www-authenticate"), await answer.json()]).toEqual([
        401,
        "Bearer",
        { message: "invalid token" },
      ]);
    } finally {
      running.stop();
    }
  });

  test("connecting_to_vaultwarden_times_out_at_the_connect_timeout", async () => {
    const hole = await blackhole();
    const proxied = await serve(state(`http://127.0.0.1:${hole.port}/vault`), false);
    const late = { code: "vault_unreachable", message: "Vaultwarden did not answer in time", hint: "Check that the Vaultwarden container runs." };
    const saved = limits.connectMs;
    limits.connectMs = 500;
    try {
      let started = performance.now();
      const request = await call(`http://127.0.0.1:${proxied.port}/vault/api/x`);
      expect([request.status, request.body.error]).toEqual([502, late]);
      expect(performance.now() - started).toBeGreaterThan(400);
      expect(performance.now() - started).toBeLessThan(3000);
      started = performance.now();
      const raw = await Raw.connect(proxied.port);
      raw.write(UPGRADE);
      const upgrade = await raw.answer();
      raw.close();
      expect([upgrade.status, JSON.parse(upgrade.body).error]).toEqual([502, late]);
      expect(performance.now() - started).toBeGreaterThan(400);
      expect(performance.now() - started).toBeLessThan(3000);
    } finally {
      limits.connectMs = saved;
      proxied.stop();
      hole.close();
    }
  });

  test("a_vault_url_without_a_port_cannot_connect", async () => {
    // `TcpStream::connect("127.0.0.1")` has no default port.
    const proxied = await serve(state("http://127.0.0.1/vault"), false);
    const down = { code: "vault_unreachable", message: "cannot connect to Vaultwarden at 127.0.0.1", hint: "Check that the Vaultwarden container runs." };
    try {
      const request = await call(`http://127.0.0.1:${proxied.port}/vault/api/x`);
      expect([request.status, request.body.error]).toEqual([502, down]);
      const raw = await Raw.connect(proxied.port);
      raw.write(UPGRADE);
      const upgrade = await raw.answer();
      raw.close();
      expect([upgrade.status, JSON.parse(upgrade.body).error]).toEqual([502, down]);
    } finally {
      proxied.stop();
    }
  });

  test("a_vault_frame_that_breaks_the_protocol_fails_the_tunnel", async () => {
    // EDGE W-1: ws's Receiver reads Vaultwarden's frames, so a masked one (a server never masks) fails the tunnel
    // with 1002 to both ends. The Rust splice passed it on, and the caller's own WebSocket failed on it.
    let after = Buffer.alloc(0);
    let closed = false;
    const listener = net.createServer((socket) => {
      let head = "";
      socket.on("data", (chunk: Buffer) => {
        if (head.includes("\r\n\r\n")) {
          after = Buffer.concat([after, chunk]);
          return;
        }
        head += chunk.toString("latin1");
        if (!head.includes("\r\n\r\n")) return;
        socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n");
        socket.write(clientFrame(0x1, utf8("masked")));
      });
      socket.on("close", () => (closed = true));
      socket.on("error", () => {});
    });
    listener.listen(0, "127.0.0.1");
    const port = (listener.address() as net.AddressInfo).port;
    const proxied = await serve(state(`http://127.0.0.1:${port}/vault`), false);
    try {
      const raw = await Raw.connect(proxied.port);
      raw.write(UPGRADE);
      expect((await raw.head()).startsWith("HTTP/1.1 101")).toBe(true);
      const close = await raw.frame();
      expect([close.opcode, close.payload.readUInt16BE(0)]).toEqual([0x8, 1002]);
      raw.close();
      await eventually(() => closed);
      // Vaultwarden got a close frame with the same code, masked as a client's.
      expect([(after[0] ?? 0) & 0x0f, (after[1] ?? 0) & 0x80, (after[1] ?? 0) & 0x7f]).toEqual([0x8, 0x80, 2]);
      const code = ((after[6] ?? 0) ^ (after[2] ?? 0)) * 256 + ((after[7] ?? 0) ^ (after[3] ?? 0));
      expect(code).toBe(1002);
    } finally {
      proxied.stop();
      listener.close();
    }
  });
});

/// A listening socket on 127.0.0.1 that never accepts, its backlog full: a connection to it hangs (as in core's
/// proxykit tests).
async function blackhole(): Promise<{ port: number; close(): void }> {
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const libc = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
    socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    bind: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    listen: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    getsockname: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
  });
  const fd = libc.symbols.socket(2, 1, 0);
  const sockaddr = new Uint8Array(16);
  const view = new DataView(sockaddr.buffer);
  if (process.platform === "darwin") sockaddr.set([16, 2]);
  else view.setUint16(0, 2, true);
  sockaddr.set([127, 0, 0, 1], 4);
  const length = new Uint32Array([16]);
  if (
    libc.symbols.bind(fd, ptr(sockaddr), 16) !== 0 ||
    libc.symbols.listen(fd, 0) !== 0 ||
    libc.symbols.getsockname(fd, ptr(sockaddr), ptr(length)) !== 0
  ) {
    throw new Error("cannot open the listening socket");
  }
  const port = view.getUint16(2, false);
  // Once pending connections fill the accept queue, the kernel drops each new SYN.
  const fillers: net.Socket[] = [];
  for (let i = 0; i < 16; i += 1) {
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => undefined);
    fillers.push(socket);
    const taken = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 300);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (!taken) break;
  }
  return {
    port,
    close() {
      for (const socket of fillers) socket.destroy();
      libc.symbols.close(fd);
      libc.close();
    },
  };
}

/// An answer with `head` (header lines) and the body `ok`.
function plain(head: string): { bytes: string } {
  return { bytes: `HTTP/1.1 200 OK\r\n${head}\r\nok` };
}

/// A chunked answer with `body` as its encoded body.
function chunkedAnswer(body: string): { bytes: string } {
  return { bytes: `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${body}` };
}

/// Counts the frames of a server's WebSocket stream by payload size, without keeping the payloads.
class FrameCounter {
  readonly sizes: number[] = [];
  #header: number[] = [];
  #remaining = 0;
  #size = 0;

  push(chunk: Uint8Array): void {
    let at = 0;
    while (at < chunk.length) {
      if (this.#remaining > 0) {
        const n = Math.min(this.#remaining, chunk.length - at);
        this.#remaining -= n;
        at += n;
        if (this.#remaining === 0) this.sizes.push(this.#size);
        continue;
      }
      this.#header.push(chunk[at] ?? 0);
      at += 1;
      if (this.#header.length < 2) continue;
      const short = (this.#header[1] ?? 0) & 0x7f;
      const need = 2 + (short === 126 ? 2 : short === 127 ? 8 : 0);
      if (this.#header.length < need) continue;
      const bytes = Buffer.from(this.#header);
      const length = short === 126 ? bytes.readUInt16BE(2) : short === 127 ? Number(bytes.readBigUInt64BE(2)) : short;
      this.#header = [];
      this.#size = length;
      this.#remaining = length;
      if (length === 0) this.sizes.push(0);
    }
  }
}
