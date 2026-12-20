// Covers proxy grants, credential injection, retries, upstream failures, body limits, and answered requests.
// API tests live in connections-api.test.ts.

import { describe, expect, test } from "bun:test";
import net from "node:net";

import type { Hono } from "hono";

import { Actor, type AppState, newId, type OmzEnv } from "../../core/index.ts";
import { moduleApp, TempDb, testState } from "../../core/testing.ts";
import { cacheGroupsForTest } from "./access.ts";
import { spec } from "./index.ts";

// Rust tests put the actor in request extensions. Here the state's authenticator supplies the current actor.
// Requests run one at a time.

interface Harness {
  state: AppState;
  app: Hono<OmzEnv>;
  actor: Actor;
}

async function attached(temp: TempDb): Promise<Harness> {
  const harness = {} as Harness;
  harness.actor = Actor.anonymous();
  harness.state = testState([spec()], { authenticator: () => Promise.resolve(harness.actor) });
  await harness.state.attachDb(await temp.connect());
  harness.app = moduleApp(harness.state);
  return harness;
}

async function withDb(body: (h: Harness) => Promise<void>): Promise<void> {
  const temp = await TempDb.create();
  if (temp === null) return;
  const h = await attached(temp);
  try {
    await body(h);
  } finally {
    await h.state.db().close();
    await temp.drop();
  }
}

function user(id: string, roles: string[]): Actor {
  return Actor.user({ id, email: `${id}@example.test`, roles });
}

interface TestRequest {
  actor: Actor;
  method: string;
  uri: string;
  payload?: unknown;
  body?: Uint8Array;
  headers?: Record<string, string>;
}

async function sendWithHeaders(h: Harness, request: TestRequest): Promise<Response> {
  const headers = new Headers(request.headers ?? {});
  let body: string | Uint8Array | undefined;
  if (request.payload !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(request.payload);
  } else if (request.body !== undefined) {
    body = request.body;
  }
  h.actor = request.actor;
  return h.app.request(`http://localhost${request.uri}`, { method: request.method, headers, body });
}

function sendJson(h: Harness, actor: Actor, method: string, uri: string, payload: unknown): Promise<Response> {
  return sendWithHeaders(h, { actor, method, uri, payload });
}

function sendEmpty(h: Harness, actor: Actor, method: string, uri: string): Promise<Response> {
  return sendWithHeaders(h, { actor, method, uri });
}

async function jsonResponse(response: Response): Promise<any> {
  return JSON.parse(await response.text());
}

function pageItems(page: any): any {
  expect(page.next_cursor).toBeNull();
  return page.items;
}

function createConnection(h: Harness, baseUrl: string, authKind: string): Promise<string> {
  return createConnectionWithAuth(h, baseUrl, "files", authKind, null);
}

async function createConnectionWithAuth(
  h: Harness,
  baseUrl: string,
  slug: string,
  authKind: string,
  authParameter: string | null,
): Promise<string> {
  const adminId = newId();
  await cacheGroupsForTest(adminId, []);
  const response = await sendJson(h, user(adminId, ["admin"]), "POST", "/api/v1/connections", {
    name: `${slug} service`,
    slug,
    description: "Shared files",
    base_url: baseUrl,
    auth_kind: authKind,
    auth_parameter: authParameter,
  });
  expect(response.status).toBe(201);
  return (await jsonResponse(response)).slug as string;
}

// The local upstream (`start_local_upstream`)

interface ObservedRequest {
  headers: Headers;
  uri: string;
}

interface Upstream {
  url: string;
  observed: ObservedRequest[];
  stop: () => void;
}

function startLocalUpstream(): Upstream {
  const observed: ObservedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    maxRequestBodySize: 64 << 20,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/v1/items") return new Response(null, { status: 404 });
      // OriginalUri: the path and the query as the client sent them.
      const raw = request.url.slice(request.url.indexOf("/", "http://".length));
      observed.push({ headers: new Headers(request.headers), uri: raw });
      await request.arrayBuffer();
      return new Response("upstream-ok", {
        headers: { connection: "x-upstream-hop", "x-upstream-hop": "discard-me", "keep-alive": "timeout=5" },
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, observed, stop: () => void server.stop(true) };
}

async function setSecret(h: Harness, slug: string, secret: string): Promise<Uint8Array> {
  const response = await sendJson(h, user(newId(), ["admin"]), "PUT", `/api/v1/connections/${slug}/secret`, {
    secret,
  });
  expect(response.status).toBe(200);
  const [row] = await h.state.db().sql.unsafe("SELECT secret_ciphertext FROM omz.connections WHERE slug = $1", [slug]);
  return new Uint8Array(row?.secret_ciphertext as Uint8Array);
}

async function grant(h: Harness, body: Record<string, unknown>): Promise<void> {
  const response = await sendJson(h, user(newId(), ["admin"]), "POST", "/api/v1/connections/grants", body);
  expect(response.status).toBe(201);
}

function grantPersonRead(h: Harness, slug: string, personId: string): Promise<void> {
  return grant(h, {
    connection_slug: slug,
    target_kind: "person",
    target_id: personId,
    level: "read",
    expires_at: null,
  });
}

function grantExpiredRead(h: Harness, slug: string, personId: string): Promise<void> {
  return grant(h, {
    connection_slug: slug,
    target_kind: "person",
    target_id: personId,
    level: "read",
    expires_at: "2000-01-01T00:00:00Z",
  });
}

function grantGroupWrite(h: Harness, slug: string, groupId: string): Promise<void> {
  return grant(h, {
    connection_slug: slug,
    target_kind: "group",
    target_id: groupId,
    level: "write",
    expires_at: null,
  });
}

function proxyGet(h: Harness, actor: Actor, slug: string): Promise<Response> {
  return sendWithHeaders(h, {
    actor,
    method: "GET",
    uri: `/api/v1/connections/${slug}/proxy/v1/items`,
    headers: {
      authorization: "Bearer client-api-key",
      connection: "x-client-hop",
      "x-client-hop": "discard-me",
      "keep-alive": "timeout=5",
    },
  });
}

function proxyToolCall(h: Harness, actor: Actor, slug: string, query: string): Promise<Response> {
  return sendJson(h, actor, "POST", `/api/v1/connections/${slug}/proxy-call`, {
    method: "GET",
    path: "/v1/items",
    query,
  });
}

function lastObserved(upstream: Upstream): ObservedRequest {
  const last = upstream.observed.at(-1);
  if (last === undefined) throw new Error("the upstream saw no request");
  return last;
}

async function assertGetInjectsSecret(h: Harness, actor: Actor, slug: string, upstream: Upstream): Promise<void> {
  const response = await proxyGet(h, actor, slug);
  expect(response.status).toBe(200);
  expect(response.headers.get("connection")).toBeNull();
  expect(response.headers.get("x-upstream-hop")).toBeNull();
  expect(response.headers.get("keep-alive")).toBeNull();
  expect(await response.text()).toBe("upstream-ok");
  const observed = lastObserved(upstream);
  // As Rust: hyper's HTTP/1.1 client sends no `connection` header, and the caller's own `connection: x-client-hop`
  // never reaches the upstream.
  expect(observed.headers.get("connection")).toBeNull();
  expect(observed.headers.get("x-client-hop")).toBeNull();
  expect(observed.headers.get("keep-alive")).toBeNull();
  expect(observed.headers.get("authorization")).toBe("Bearer upstream-private-token");
}

async function assertPostDenied(h: Harness, actor: Actor, slug: string): Promise<void> {
  const response = await sendWithHeaders(h, {
    actor,
    method: "POST",
    uri: `/api/v1/connections/${slug}/proxy/v1/items`,
  });
  expect(response.status).toBe(403);
  const body = (await jsonResponse(response)) as { error: { code: string; message: string; hint: string } };
  expect(body.error.code).toBe("forbidden");
  expect(body.error.message).toBe("missing permission connections:grant");
  expect(body.error.hint).toContain(`POST needs a write grant on ${slug}`);
}

async function assertCallLog(h: Harness): Promise<void> {
  const logged = await h.state
    .db()
    .sql.unsafe("SELECT method, status FROM omz.connections_calls ORDER BY created_at");
  expect(logged.map((row) => [row.method, row.status])).toEqual([
    ["GET", 200],
    ["POST", 403],
    ["GET", 403],
    ["POST", 200],
    ["GET", 403],
    ["GET", 200],
    ["GET", 200],
    ["GET", 200],
  ]);
  const [audited] = await h.state
    .db()
    .sql.unsafe("SELECT count(*)::int8 AS n FROM omz.audit_log WHERE action = 'connections.proxy.write'");
  expect(Number(audited?.n)).toBe(2);

  const response = await sendEmpty(h, user(newId(), ["admin"]), "GET", "/api/v1/connections/call-log");
  expect(response.status).toBe(200);
  const calls = pageItems(await jsonResponse(response));
  expect(calls.length).toBe(8);
  expect(calls[0].created_at >= calls[7].created_at).toBe(true);
}

async function assertSecretStorage(h: Harness, slug: string): Promise<void> {
  const stored = await setSecret(h, slug, "upstream-private-token");
  const key = await h.state.db().sql.unsafe("SELECT value FROM omz.settings WHERE key = 'connections.secret_key'");
  expect(key.length).toBe(1);
  expect(Buffer.from(stored).includes(Buffer.from("upstream-private-token"))).toBe(false);
}

async function assertExpiredGrantDenied(h: Harness, slug: string): Promise<void> {
  const expiredId = newId();
  await grantExpiredRead(h, slug, expiredId);
  await cacheGroupsForTest(expiredId, []);
  const response = await proxyGet(h, user(expiredId, ["connections:read"]), slug);
  expect(response.status).toBe(403);
}

async function assertProxyGrantBoundary(h: Harness, slug: string, groupId: string, upstream: Upstream): Promise<void> {
  const outsiderId = newId();
  await cacheGroupsForTest(outsiderId, []);
  const denied = await proxyGet(h, user(outsiderId, ["connections:read"]), slug);
  expect(denied.status).toBe(403);
  const body = (await jsonResponse(denied)) as { error: { code: string; message: string; hint: string } };
  expect([body.error.code, body.error.message]).toEqual(["forbidden", "missing permission connections:grant"]);
  expect(body.error.hint).toContain(`You have no grant on ${slug}. Ask for access with omzero connections`);

  const groupMemberId = newId();
  await cacheGroupsForTest(groupMemberId, [groupId]);
  const allowed = await proxyGet(h, user(groupMemberId, ["connections:read"]), slug);
  expect(allowed.status).toBe(200);
  expect(await allowed.text()).toBe("upstream-ok");
  expect(lastObserved(upstream).headers.get("authorization")).not.toBeNull();
}

async function assertProxyToolQueries(h: Harness, actor: Actor, slug: string, upstream: Upstream): Promise<void> {
  for (const query of ["item=42", ""]) {
    const response = await proxyToolCall(h, actor, slug, query);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("upstream-ok");
    const expectedUri = query === "" ? "/v1/items" : `/v1/items?${query}`;
    expect(lastObserved(upstream).uri).toBe(expectedUri);
  }
  // As v0.2.5: `<`, `>` and `` ` `` in the path, and `<`, `>` and `"` in the query, are refused, never sent.
  const seen = upstream.observed.length;
  const refused: [string, string][] = [["/v1/a<b", ""], ["/v1/a>b", ""], ["/v1/a`b", ""], ["/v1/items", "x=<y>"], ["/v1/items", 'x="y"']];
  for (const [path, query] of refused) {
    const response = await sendJson(h, actor, "POST", `/api/v1/connections/${slug}/proxy-call`, { method: "GET", path, query });
    expect([response.status, (await jsonResponse(response)).error.code], `${path}?${query}`).toEqual([400, "invalid_path"]);
  }
  expect(upstream.observed.length).toBe(seen);
}

// The closing upstream (`start_closing_upstream`, `read_request`) and log capture (`LogCapture`)

interface ClosingUpstream {
  url: string;
  bodies: Buffer[];
  connections: () => number;
  stop: () => void;
}

/// Reads HTTP/1.1 requests off one socket: `next()` resolves with the body of the next request, or an empty
/// buffer when the peer closes first.
function requestReader(socket: net.Socket): () => Promise<Buffer> {
  let data = Buffer.alloc(0);
  let closed = false;
  let wake: (() => void) | null = null;
  socket.on("data", (chunk: Buffer) => {
    data = Buffer.concat([data, chunk]);
    wake?.();
  });
  const end = () => {
    closed = true;
    wake?.();
  };
  socket.on("end", end);
  socket.on("close", end);
  socket.on("error", end);
  return async () => {
    for (;;) {
      const headEnd = data.indexOf("\r\n\r\n");
      if (headEnd !== -1) {
        const head = data.subarray(0, headEnd).toString("latin1").toLowerCase();
        const line = head.split("\r\n").find((l) => l.startsWith("content-length:"));
        const length = line === undefined ? 0 : Number(line.slice("content-length:".length).trim());
        if (data.length >= headEnd + 4 + length) {
          const body = Buffer.from(data.subarray(headEnd + 4, headEnd + 4 + length));
          data = Buffer.from(data.subarray(headEnd + 4 + length));
          return body;
        }
      }
      if (closed) return Buffer.alloc(0);
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = null;
    }
  };
}

async function startClosingUpstream(): Promise<ClosingUpstream> {
  const bodies: Buffer[] = [];
  const sockets = new Set<net.Socket>();
  let opened = 0;
  const server = net.createServer((socket) => {
    opened += 1;
    sockets.add(socket);
    const next = requestReader(socket);
    void (async () => {
      const body = await next();
      bodies.push(body);
      socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
      // The next request on this kept-alive connection is read and never answered: the connection closes.
      await next();
      socket.destroy();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    bodies,
    connections: () => opened,
    stop: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/// Captures what the core logger writes on stderr while `body` runs (`tracing_subscriber::fmt` without ANSI).
async function withLogs(body: (text: () => string) => Promise<void>): Promise<void> {
  const original = process.stderr.write.bind(process.stderr);
  let captured = "";
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  try {
    // ANSI escapes split `key=value`; strip them as `with_ansi(false)` would not write them.
    await body(() => captured.replace(ANSI, ""));
  } finally {
    process.stderr.write = original;
  }
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/// A free local port nobody listens on (bound, then closed).
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("connections proxy", () => {
  test("proxy_checks_grants_and_injects_an_unreturned_credential", async () => {
    await withDb(async (h) => {
      const upstream = startLocalUpstream();
      try {
        const requesterId = newId();
        const slug = await createConnection(h, upstream.url, "bearer");
        await assertSecretStorage(h, slug);
        await grantPersonRead(h, slug, requesterId);
        await cacheGroupsForTest(requesterId, []);
        const requester = user(requesterId, ["connections:read"]);
        await assertGetInjectsSecret(h, requester, slug, upstream);
        await assertPostDenied(h, requester, slug);
        await assertExpiredGrantDenied(h, slug);

        const groupId = newId();
        await grantGroupWrite(h, slug, groupId);
        await cacheGroupsForTest(requesterId, [groupId]);
        const response = await sendWithHeaders(h, {
          actor: requester,
          method: "POST",
          uri: `/api/v1/connections/${slug}/proxy/v1/items`,
        });
        expect(response.status).toBe(200);
        await response.arrayBuffer();
        await assertProxyGrantBoundary(h, slug, groupId, upstream);
        await assertProxyToolQueries(h, requester, slug, upstream);
        await assertCallLog(h);

        const escaped = await sendWithHeaders(h, {
          actor: user(requesterId, ["connections:read"]),
          method: "GET",
          uri: `/api/v1/connections/${slug}/proxy/%2e%2e/secrets`,
        });
        // Rust rejects this with 400 `invalid_path`. Bun's WHATWG URL parser resolves `%2e%2e` to `..` before routing.
        // The request then reaches an unmatched `/api/v1/connections/{slug}/secrets` path and returns 404.
        // The proxy does not forward it upstream.
        expect(escaped.status).toBe(404);
        expect(new URL(`http://localhost/api/v1/connections/${slug}/proxy/%2e%2e/secrets`).pathname).toBe(
          `/api/v1/connections/${slug}/secrets`,
        );
      } finally {
        upstream.stop();
      }
    });
  });

  test("proxy_injects_header_basic_and_query_credentials", async () => {
    await withDb(async (h) => {
      const upstream = startLocalUpstream();
      try {
        const requesterId = newId();
        const requester = user(requesterId, ["connections:read"]);
        await cacheGroupsForTest(requesterId, []);
        const cases: [string, string, string | null, string][] = [
          ["header-connection", "header", "X-Service-Key", "header-secret"],
          ["basic-connection", "basic", null, "username:password"],
          ["query-connection", "query", "access_token", "query-secret"],
          ["none-connection", "none", null, ""],
        ];
        for (const [connectionSlug, authKind, authParameter, secret] of cases) {
          const slug = await createConnectionWithAuth(h, upstream.url, connectionSlug, authKind, authParameter);
          if (authKind !== "none") await setSecret(h, slug, secret);
          await grantPersonRead(h, slug, requesterId);
          const response = await proxyGet(h, requester, slug);
          expect(response.status).toBe(200);
          expect(await response.text()).toBe("upstream-ok");
          const request = lastObserved(upstream);
          if (authKind === "header") {
            expect(request.headers.get("x-service-key")).toBe(secret);
            expect(request.headers.get("authorization")).toBeNull();
          } else if (authKind === "basic") {
            expect(request.headers.get("authorization")).toBe("Basic dXNlcm5hbWU6cGFzc3dvcmQ=");
          } else if (authKind === "query") {
            expect(request.uri.includes("access_token=query-secret")).toBe(true);
            expect(request.headers.get("authorization")).toBeNull();
          } else {
            expect(request.uri.includes("?")).toBe(false);
            expect(request.headers.get("authorization")).toBeNull();
          }
        }
      } finally {
        upstream.stop();
      }
    });
  });

  test("proxy_retries_once_on_a_kept_alive_connection_the_upstream_closed", async () => {
    await withLogs(async (logs) => {
      await withDb(async (h) => {
        const upstream = await startClosingUpstream();
        try {
          const slug = await createConnectionWithAuth(h, upstream.url, "closing", "query", "token");
          await setSecret(h, slug, "query-secret-value");
          const [person, group] = [newId(), newId()];
          await grantGroupWrite(h, slug, group);
          await cacheGroupsForTest(person, [group]);
          const sent = ["first", "second", "third"];
          for (const body of sent) {
            const response = await sendJson(
              h,
              user(person, ["connections:read"]),
              "POST",
              `/api/v1/connections/${slug}/proxy/v1/items`,
              { body },
            );
            expect(response.status, body).toBe(200);
            expect(await response.text()).toBe("ok");
            await Bun.sleep(50);
          }
          expect(upstream.connections()).toBe(3);
          const expected = sent.map((body) => Buffer.from(JSON.stringify({ body })));
          expect(upstream.bodies).toEqual(expected);
          const logged = logs();
          // As in v0.2.5: a POST is never resent by the client, so the proxy retries the stale connection itself.
          expect(count(logged, "retrying once"), logged).toBe(2);
          expect(count(logged, "upstream request failed"), logged).toBe(0);
          expect(logged.includes("query-secret-value"), logged).toBe(false);
        } finally {
          upstream.stop();
        }
      });
    });
  });

  // As in Rust, a call sends its body at most twice. Core never resends a POST, so the proxy's own retry is the second send.
  test("one call never sends its body more than twice on a stale connection", async () => {
    await withLogs(async (logs) => {
      await withDb(async (h) => {
        // The first connection answers one request, then reads and closes the next one.
        // Later connections read one request and close without answering.
        const bodies: Buffer[] = [];
        const sockets = new Set<net.Socket>();
        let opened = 0;
        const server = net.createServer((socket) => {
          opened += 1;
          const first = opened === 1;
          sockets.add(socket);
          const next = requestReader(socket);
          void (async () => {
            const body = await next();
            if (body.length > 0) bodies.push(body);
            if (first) {
              socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
              const stale = await next();
              if (stale.length > 0) bodies.push(stale);
            }
            socket.destroy();
          })();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
        try {
          const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
          const slug = await createConnectionWithAuth(h, url, "stale", "query", "token");
          await setSecret(h, slug, "query-secret-value");
          const [person, group] = [newId(), newId()];
          await grantGroupWrite(h, slug, group);
          await cacheGroupsForTest(person, [group]);
          const actor = user(person, ["connections:read"]);
          const uri = `/api/v1/connections/${slug}/proxy/v1/items`;
          const answered = await sendJson(h, actor, "POST", uri, { body: "first" });
          expect(await answered.text()).toBe("ok");
          await Bun.sleep(50);
          const failed = await sendJson(h, actor, "POST", uri, { body: "second" });
          expect(failed.status).toBe(502);
          expect((await jsonResponse(failed)).error.code).toBe("upstream_error");
          const second = Buffer.from(JSON.stringify({ body: "second" }));
          // The stale connection and the proxy's own retry: two sends, never a third.
          expect(bodies.filter((body) => body.equals(second)).length).toBe(2);
          const logged = logs();
          expect(count(logged, "retrying once"), logged).toBe(1);
          expect(count(logged, "upstream request failed"), logged).toBe(1);
          expect(logged.includes("query-secret-value"), logged).toBe(false);
        } finally {
          server.close();
          for (const socket of sockets) socket.destroy();
        }
      });
    });
  });

  // A fresh-connection failure is not retried by core. The proxy retries it once, so the body is sent twice.
  test("a failure core did not resend is retried by the proxy, once", async () => {
    await withLogs(async (logs) => {
      await withDb(async (h) => {
        // Every connection reads one request and closes without an answer.
        const bodies: Buffer[] = [];
        const sockets = new Set<net.Socket>();
        const server = net.createServer((socket) => {
          sockets.add(socket);
          const next = requestReader(socket);
          void (async () => {
            const body = await next();
            if (body.length > 0) bodies.push(body);
            socket.destroy();
          })();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
        try {
          const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
          const slug = await createConnectionWithAuth(h, url, "fresh", "query", "token");
          await setSecret(h, slug, "query-secret-value");
          const [person, group] = [newId(), newId()];
          await grantGroupWrite(h, slug, group);
          await cacheGroupsForTest(person, [group]);
          const uri = `/api/v1/connections/${slug}/proxy/v1/items`;
          const failed = await sendJson(h, user(person, ["connections:read"]), "POST", uri, { body: "only" });
          expect(failed.status).toBe(502);
          expect((await jsonResponse(failed)).error.code).toBe("upstream_error");
          const only = Buffer.from(JSON.stringify({ body: "only" }));
          expect(bodies.filter((body) => body.equals(only)).length).toBe(2);
          const logged = logs();
          expect(count(logged, "retrying once"), logged).toBe(1);
          expect(count(logged, "upstream request failed"), logged).toBe(1);
          expect(logged.includes("query-secret-value"), logged).toBe(false);
        } finally {
          server.close();
          for (const socket of sockets) socket.destroy();
        }
      });
    });
  });

  test("proxy_reports_a_second_failure_as_a_bad_gateway_and_logs_its_cause", async () => {
    await withLogs(async (logs) => {
      await withDb(async (h) => {
        const port = await closedPort();
        const slug = await createConnection(h, `http://127.0.0.1:${port}`, "none");
        const person = newId();
        await grantPersonRead(h, slug, person);
        await cacheGroupsForTest(person, []);
        const response = await proxyGet(h, user(person, ["connections:read"]), slug);
        expect(response.status).toBe(502);
        expect((await jsonResponse(response)).error.code).toBe("upstream_error");
        const logged = logs();
        expect(count(logged, "retrying once"), logged).toBe(1);
        expect(count(logged, "upstream request failed"), logged).toBe(1);
        expect(logged.toLowerCase().includes("refused"), logged).toBe(true);
        const [row] = await h.state
          .db()
          .sql.unsafe("SELECT status FROM omz.connections_calls WHERE connection_slug = $1", [slug]);
        expect(row?.status).toBe(502);
      });
    });
  });

  test("proxy_forwards_bodies_up_to_32_mib", async () => {
    await withDb(async (h) => {
      const upstream = startLocalUpstream();
      try {
        const slug = await createConnection(h, upstream.url, "none");
        const [person, group] = [newId(), newId()];
        await grantGroupWrite(h, slug, group);
        await cacheGroupsForTest(person, [group]);
        for (const [size, expected] of [
          [2 << 20, 200],
          [32 << 20, 200],
          [(32 << 20) + 1, 413],
        ] as const) {
          const response = await sendWithHeaders(h, {
            actor: user(person, ["connections:read"]),
            method: "PUT",
            uri: `/api/v1/connections/${slug}/proxy/v1/items`,
            body: new Uint8Array(size).fill(0x78),
          });
          expect(response.status, `${size} bytes`).toBe(expected);
          await response.arrayBuffer();
        }
      } finally {
        upstream.stop();
      }
    });
  }, 60_000);

  test("proxy_does_not_retry_once_the_upstream_has_answered", async () => {
    await withLogs(async (logs) => {
      await withDb(async (h) => {
        let hits = 0;
        const looping = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch(request) {
            if (new URL(request.url).pathname !== "/v1/items") return new Response(null, { status: 404 });
            hits += 1;
            return new Response(null, { status: 302, headers: { location: "/v1/items" } });
          },
        });
        try {
          const slug = await createConnection(h, `http://127.0.0.1:${looping.port}`, "none");
          const person = newId();
          await grantPersonRead(h, slug, person);
          await cacheGroupsForTest(person, []);
          const response = await proxyGet(h, user(person, ["connections:read"]), slug);
          expect(response.status).toBe(502);
          const logged = logs();
          expect(logged.includes("retrying once"), logged).toBe(false);
          expect(logged.includes("upstream request failed"), logged).toBe(true);
          expect(hits).toBeLessThanOrEqual(11);
        } finally {
          void looping.stop(true);
        }
      });
    });
  });
});
