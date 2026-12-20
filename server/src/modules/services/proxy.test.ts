import { afterAll, describe, expect, test } from "bun:test";
import { connect, createServer, type Socket } from "node:net";

import type { Server, ServerWebSocket } from "bun";
import { Hono } from "hono";

import { MAX_HEADER_SIZE, type OmzEnv, Receiver, SocketAddr, VERSION, websocket } from "../../core/index.ts";
import { fromValue, type Manifest } from "./manifest.ts";
import {
  type Limits,
  modulePermissions,
  ProxyError,
  requestTarget,
  send,
  serviceHeaders,
} from "./proxy.ts";

const LOCAL = SocketAddr.of("127.0.0.1", 17500);

/** The first value of `name` among the headers `serviceHeaders` gives. */
function header(pairs: [string, string][], name: string): string | null {
  return pairs.find(([n]) => n === name)?.[1] ?? null;
}

function incoming(pairs: [string, string][]): Headers {
  const headers = new Headers();
  for (const [name, value] of pairs) headers.append(name, value);
  return headers;
}

function manifest(): Manifest {
  return fromValue({
    id: "hello",
    name: "Hello",
    version: "1",
    runtime: { image: "localhost/hello:1" },
    permissions: { "hello:greet": "Greet" },
  });
}

describe("proxy", () => {
  test("proxy_failures_answer_with_the_side_that_failed", async () => {
    const down = ProxyError.connect(LOCAL, new Error("refused"));
    expect(down.intoResponse().status).toBe(502);
    // Rust also rejected a request with method "NOT A METHOD". Here, `http::Uri` rejects the target.
    let bad: unknown;
    try {
      requestTarget("/not a target");
    } catch (error) {
      bad = error;
    }
    expect(bad).toBeInstanceOf(ProxyError);
    const answer = (bad as ProxyError).intoResponse();
    expect(answer.status).toBe(400);
    expect(((await answer.json()) as { error: { code: string } }).error.code).toBe("bad_service_request");
  });

  test("every_x_omz_and_x_forwarded_header_from_outside_is_dropped", () => {
    const headers = incoming([
      ["x-omz-module", "forged"],
      ["x-forwarded-port", "1"],
    ]);
    const out = serviceHeaders(headers, LOCAL, null, null);
    expect(header(out, "x-omz-module")).toBeNull();
    expect(header(out, "x-forwarded-port")).toBeNull();
  });

  test("permissions_are_the_module_s_own_with_levels_implied", () => {
    const all = ["hello:read", "hello:write", "hello:admin", "hello:greet"];
    const cases: [string[], string[]][] = [
      [["admin"], ["hello:read", "hello:write", "hello:admin", "hello:greet"]],
      [["hello:admin"], ["hello:read", "hello:write", "hello:admin", "hello:greet"]],
      [["hello:write"], ["hello:read", "hello:write"]],
      [["member", "hello:read", "people:read"], ["hello:read"]],
      [["hello:greet"], ["hello:greet"]],
      [["people:admin"], []],
    ];
    expect(modulePermissions(["admin"], manifest())).toEqual(all);
    for (const [roles, expected] of cases) {
      expect(modulePermissions(roles, manifest())).toEqual(expected);
    }
  });

  test("server_credentials_and_spoofed_headers_never_reach_the_service", () => {
    const headers = incoming([
      ["authorization", "Bearer omz_k_secret"],
      ["cookie", "omz_session=abc; theme=dark"],
      ["cookie", "vendor=7"],
      ["x-omz-actor", "forged"],
      ["x-forwarded-for", "6.6.6.6"],
      ["connection", "keep-alive"],
      ["host", "work.example.com"],
      ["accept", "text/event-stream"],
    ]);
    const client = SocketAddr.parse("203.0.113.9:5000");
    const out = serviceHeaders(headers, LOCAL, "tok", client);
    expect(header(out, "authorization")).toBeNull();
    expect(header(out, "connection")).toBeNull();
    expect(header(out, "cookie")).toBe("theme=dark; vendor=7");
    expect(header(out, "x-omz-actor")).toBe("tok");
    expect(header(out, "x-forwarded-for")).toBe("203.0.113.9");
    expect(header(out, "x-forwarded-host")).toBe("work.example.com");
    expect(header(out, "x-forwarded-proto")).toBe("https");
    expect(header(out, "host")).toBe("127.0.0.1:17500");
    expect(header(out, "accept")).toBe("text/event-stream");
    expect(header(out, "x-request-id")?.length).toBe(36);
  });

  test("an_upgrade_header_without_connection_upgrade_is_dropped", () => {
    let out = serviceHeaders(
      incoming([
        ["upgrade", "h2c"],
        ["connection", "keep-alive"],
      ]),
      LOCAL,
      null,
      null,
    );
    expect(header(out, "upgrade")).toBeNull();
    expect(header(out, "connection")).toBeNull();
    out = serviceHeaders(incoming([["connection", "upgrade"]]), LOCAL, null, null);
    expect(header(out, "connection")).toBeNull();
  });

  test("anonymous_calls_carry_no_actor_and_keep_their_request_id", () => {
    const headers = incoming([
      ["cookie", "omz_session=abc"],
      ["x-request-id", "req-1"],
      ["upgrade", "websocket"],
      ["connection", "Upgrade"],
      ["te", "trailers"],
    ]);
    const out = serviceHeaders(headers, LOCAL, null, null);
    expect(header(out, "te")).toBeNull();
    expect(header(out, "x-omz-actor")).toBeNull();
    expect(header(out, "cookie")).toBeNull();
    expect(header(out, "x-forwarded-for")).toBeNull();
    expect(header(out, "x-request-id")).toBe("req-1");
    expect(header(out, "upgrade")).toBe("websocket");
    expect(header(out, "connection")).toBe("upgrade");
  });

  // TypeScript only: the request targets hyper writes, and the order the service's headers go out in.

  test("targets_go_out_as_http_takes_them", () => {
    expect(requestTarget("/api/v1/hello/echo?x=1&y=%41")).toBe("/api/v1/hello/echo?x=1&y=%41");
    expect(requestTarget("/ui/a.js#top")).toBe("/ui/a.js");
    expect(requestTarget("/ui/{\"json\"}|é?q=`")).toBe("/ui/{\"json\"}|é?q=`");
    for (const bad of ["/ui/a b", "/ui/<x>", "/ui/a`b", "/ui/x?q=\"", "/ui/x?q=a b", "ui/x", ""]) {
      expect(() => requestTarget(bad)).toThrow(ProxyError);
    }
    // `http::Uri` keeps dot segments and backslashes, and hyper sent them as they were.
    for (const kept of ["/ui/../api/v1/hello", "/ui/./x", "/ui/%2e%2E/x", "/ui/a\\b", "/ui/.%2e", "/ui/..x/.y"]) {
      expect(requestTarget(kept)).toBe(kept);
    }
  });

  test("service_headers_name_each_header_once_and_keep_the_client_s_order", () => {
    const headers = incoming([
      ["zeta", "1"],
      ["x-request-id", "req-2"],
      ["accept", "a"],
      ["connection", "keep-alive"],
      ["cookie", "omz_session=abc; theme=dark"],
      ["host", "work.example.com"],
      ["beta", "2"],
    ]);
    const out = serviceHeaders(headers, LOCAL, "tok", SocketAddr.parse("203.0.113.9:5000"));
    expect(out.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([
      ["accept", "a"],
      ["beta", "2"],
      ["cookie", "theme=dark"],
      ["host", "127.0.0.1:17500"],
      ["x-forwarded-for", "203.0.113.9"],
      ["x-forwarded-host", "work.example.com"],
      ["x-forwarded-proto", "https"],
      ["x-omz-actor", "tok"],
      ["x-request-id", "req-2"],
      ["zeta", "1"],
    ]);
    // The client's headers that pass through unchanged keep the order they came in.
    const order: string[] = [];
    headers.forEach((_, name) => order.push(name));
    const passed = new Set(["accept", "beta", "zeta"]);
    expect(out.map(([name]) => name).filter((name) => passed.has(name))).toEqual(order.filter((name) => passed.has(name)));
  });
});

// WebSocket upgrades end to end: a client, the proxy's exchange (`send`) behind `Bun.serve` with core's
// WebSocket handler, and a fake service. The Rust proxy spliced the two connections, so everything below
// reached the other end unchanged there.

const MiB = 1024 * 1024;

interface Heard {
  handshakes: Record<string, string>[];
  events: unknown[];
  flooded: number;
}

interface ServiceData {
  mode: string;
}

/** A service with a WebSocket at `/ws` (`?flood` sends 64 MiB), a refusal at `/refuse` and an echo at `/echo`. */
function fakeService(heard: Heard): Server<ServiceData> {
  return Bun.serve<ServiceData>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      const url = new URL(request.url);
      const headers: Record<string, string> = {};
      request.headers.forEach((value, name) => {
        headers[name] = value;
      });
      if (url.pathname === "/refuse") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"refused":'));
            controller.enqueue(new TextEncoder().encode("true}"));
            controller.close();
          },
        });
        return new Response(body, { status: 403, headers: { "content-type": "application/json", "x-why": "no" } });
      }
      if (url.pathname === "/echo") return Response.json({ path: url.pathname + url.search, headers });
      heard.handshakes.push(headers);
      const offered = request.headers.get("sec-websocket-protocol");
      const answer: Record<string, string> = { "set-cookie": "ws=1", "x-service": "yes" };
      if (offered?.split(",").some((p) => p.trim() === "b") === true) answer["sec-websocket-protocol"] = "b";
      else request.headers.delete("sec-websocket-protocol");
      const mode = url.searchParams.has("flood") ? "flood" : "echo";
      return server.upgrade(request, { headers: answer, data: { mode } }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      idleTimeout: 0,
      sendPings: false,
      maxPayloadLength: 128 * MiB,
      open(ws) {
        if (ws.data.mode !== "flood") return;
        const chunk = new Uint8Array(MiB);
        const pump = (): void => {
          while (heard.flooded < 64) {
            heard.flooded += 1;
            if (ws.send(chunk) === -1) return;
          }
        };
        (ws as ServerWebSocket<ServiceData> & { pump?: () => void }).pump = pump;
        pump();
      },
      drain(ws) {
        (ws as ServerWebSocket<ServiceData> & { pump?: () => void }).pump?.();
      },
      message(ws, message) {
        if (message === "close-me") ws.close(4001, "asked");
        else if (message === "ping-me") ws.ping(new Uint8Array([7, 7]));
        else if (typeof message === "string") ws.send(`${message.toUpperCase()}`);
        else ws.send(new Uint8Array([...new Uint8Array(message)].toReversed()));
      },
      ping(_ws, data) {
        heard.events.push(["ping", [...data]]);
      },
      pong(_ws, data) {
        heard.events.push(["pong", [...data]]);
      },
      close(_ws, code, reason) {
        heard.events.push(["close", code, reason]);
      },
    },
  });
}

/**
 * Exposes the proxy exchange with the service at `port` as a Hono app.
 * Each request uses its own target unless `target` is given.
 * `limits` override Rust's timeouts.
 */
function proxyApp(port: number, limits?: Limits, target?: string): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  const addr = SocketAddr.of("127.0.0.1", port);
  app.all("*", async (c) => {
    const url = new URL(c.req.url);
    try {
      return await send(c, addr, target ?? url.pathname + url.search, "tok", limits);
    } catch (error) {
      if (error instanceof ProxyError) return error.intoResponse();
      throw error;
    }
  });
  return app;
}

/** The proxy's exchange with the service at `port`, behind `Bun.serve` as the server runs it. */
function proxyTo(port: number, limits?: Limits): Server<unknown> {
  const app = proxyApp(port, limits);
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, server) => app.fetch(request, { server }),
    websocket: websocket as never,
  });
}

const servers: { stop(force?: boolean): unknown }[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
});

function setUp(): { heard: Heard; proxy: Server<unknown>; url: string } {
  const heard: Heard = { handshakes: [], events: [], flooded: 0 };
  const service = fakeService(heard);
  const proxy = proxyTo(service.port ?? 0);
  servers.push(service, proxy);
  return { heard, proxy, url: `ws://127.0.0.1:${proxy.port}` };
}

function opened(url: string, init: { headers?: Record<string, string>; protocols?: string[] } = {}): Promise<WebSocket> {
  const ws = new WebSocket(url, init as never);
  ws.binaryType = "arraybuffer";
  return new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error("the WebSocket did not open")), { once: true });
  });
}

function messages(ws: WebSocket): unknown[] {
  const got: unknown[] = [];
  ws.addEventListener("message", (event) => {
    got.push(typeof event.data === "string" ? event.data : [...new Uint8Array(event.data as ArrayBuffer)]);
  });
  return got;
}

function closed(ws: WebSocket): Promise<[number, string]> {
  return new Promise((resolve) => ws.addEventListener("close", (event) => resolve([event.code, event.reason])));
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

/** A handshake written by hand, so the test knows every byte the client sent. */
function rawHandshake(
  port: number,
  path: string,
  lines: string[],
): Promise<{ head: string; rest: string; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      const end = text.indexOf("\r\n\r\n");
      if (end !== -1) {
        socket.pause();
        socket.removeAllListeners("data");
        resolve({ head: text.slice(0, end + 4), rest: text.slice(end + 4), socket });
      }
    });
    socket.on("error", reject);
    socket.write(`GET ${path} HTTP/1.1\r\n${lines.map((line) => `${line}\r\n`).join("")}\r\n`);
  });
}

const KEY = "dGhlIHNhbXBsZSBub25jZQ==";

function bytes(data: ArrayBuffer | Uint8Array): number[] {
  return [...new Uint8Array(data)];
}

/** A frame as a service writes it, unmasked; `first` is the byte with the FIN bit, the reserved bits and the opcode. */
function serviceFrame(first: number, payload: Uint8Array): Buffer {
  const size = payload.length;
  const head = Buffer.alloc(size < 126 ? 2 : size < 0x1_0000 ? 4 : 10);
  head[0] = first;
  if (size < 126) {
    head[1] = size;
  } else if (size < 0x1_0000) {
    head[1] = 126;
    head.writeUInt16BE(size, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(size), 2);
  }
  return Buffer.concat([head, payload]);
}

/** `size` bytes that count up, modulo 251. */
function counting(size: number): Uint8Array {
  return new Uint8Array(size).map((_, i) => i % 251);
}

/** A raw service that switches the handshake it gets, then runs `frames` on the connection. */
function switchingService(frames: (socket: Socket) => unknown): Promise<{ port: number; conns: Conn[] }> {
  return rawService((conn) => {
    void conn.head.then(() => {
      conn.socket.setNoDelay(true);
      conn.socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n");
      return frames(conn.socket);
    });
  });
}

/** A client of the proxy at `port` recording every message and ping from the start, and how it was closed. */
function listening(port: number): { seen: unknown[]; end: Promise<[number, string]> } {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  ws.binaryType = "arraybuffer";
  const seen = messages(ws);
  ws.addEventListener("ping" as never, (event: { data: ArrayBuffer }) => seen.push(["ping", bytes(event.data)]));
  return { seen, end: closed(ws) };
}

describe("proxy websocket", () => {
  test("websocket_subprotocols_are_offered_to_the_service_and_its_choice_answers_the_client", async () => {
    const { heard, url } = setUp();
    const chosen = await opened(`${url}/ws`, { protocols: ["a", "b"] });
    expect(chosen.protocol).toBe("b");
    expect(heard.handshakes[0]?.["sec-websocket-protocol"]).toBe("a, b");
    chosen.close();
    // A service that takes none of the offered protocols (Bun.serve would always take the first one).
    const plain = createServer((socket) => {
      socket.once("data", () => socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n"));
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => plain.once("listening", resolve));
    const proxy = proxyTo((plain.address() as { port: number }).port);
    servers.push(proxy, { stop: () => plain.close() });
    const none = await rawHandshake(proxy.port ?? 0, "/ws", [
      "host: x",
      "connection: upgrade",
      "upgrade: websocket",
      "sec-websocket-version: 13",
      `sec-websocket-key: ${KEY}`,
      "sec-websocket-protocol: a, c",
    ]);
    expect(none.head).toStartWith("HTTP/1.1 101 ");
    expect(none.head.toLowerCase()).not.toContain("sec-websocket-protocol");
    none.socket.destroy();
    const raw = await rawHandshake(Number(new URL(url).port), "/ws", [
      "host: x",
      "connection: upgrade",
      "upgrade: websocket",
      "sec-websocket-version: 13",
      `sec-websocket-key: ${KEY}`,
      "sec-websocket-protocol: c, b",
    ]);
    expect(raw.head.match(/sec-websocket-protocol: [^\r]*/gi)).toEqual(["Sec-WebSocket-Protocol: b"]);
    raw.socket.destroy();
  });

  test("websocket_handshakes_carry_the_headers_rust_forwarded", async () => {
    const { heard, url } = setUp();
    const raw = await rawHandshake(Number(new URL(url).port), "/ws?x=1", [
      "host: work.example.com",
      "connection: keep-alive, Upgrade",
      "upgrade: websocket",
      "sec-websocket-version: 13",
      `sec-websocket-key: ${KEY}`,
      "sec-websocket-extensions: permessage-deflate",
      "authorization: Bearer omz_k_secret",
      "cookie: omz_session=abc; theme=dark",
      "x-omz-actor: forged",
      "x-forwarded-for: 6.6.6.6",
      "origin: https://work.example.com",
      "x-request-id: req-9",
    ]);
    expect(raw.head).toStartWith("HTTP/1.1 101 ");
    expect(raw.head).toContain("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n");
    expect(raw.head.toLowerCase()).toContain("set-cookie: ws=1\r\n");
    expect(raw.head.toLowerCase()).toContain("x-service: yes\r\n");
    expect(raw.head.toLowerCase()).not.toContain("sec-websocket-extensions");
    raw.socket.destroy();
    const seen = heard.handshakes[0] ?? {};
    const proxyPort = new URL(url).port;
    expect(seen).toEqual({
      connection: "upgrade",
      cookie: "theme=dark",
      host: expect.stringMatching(/^127\.0\.0\.1:\d+$/) as unknown as string,
      origin: "https://work.example.com",
      "sec-websocket-key": KEY,
      "sec-websocket-version": "13",
      upgrade: "websocket",
      "x-forwarded-for": "127.0.0.1",
      "x-forwarded-host": "work.example.com",
      "x-forwarded-proto": "https",
      "x-omz-actor": "tok",
      "x-request-id": "req-9",
    });
    expect(seen["host"]).not.toBe(`127.0.0.1:${proxyPort}`);
  });

  test("websocket_text_and_binary_frames_pass_both_ways", async () => {
    const { url } = setUp();
    const ws = await opened(`${url}/ws`);
    const got = messages(ws);
    ws.send("hello, wörld");
    ws.send(new Uint8Array([1, 2, 3]));
    ws.send("");
    ws.send(new Uint8Array(0));
    ws.send("x".repeat(70_000));
    ws.send(new Uint8Array(MiB).fill(5));
    await until(() => got.length === 6);
    expect(got.slice(0, 4)).toEqual(["HELLO, WÖRLD", [3, 2, 1], "", []]);
    expect(got[4]).toBe("X".repeat(70_000));
    expect((got[5] as number[]).length).toBe(MiB);
    ws.close();
  });

  test("websocket_close_codes_and_reasons_pass_both_ways", async () => {
    const { heard, url } = setUp();
    const byService = await opened(`${url}/ws`);
    const first = closed(byService);
    byService.send("close-me");
    expect(await first).toEqual([4001, "asked"]);
    // The client's answer to the service's close (Bun's client echoes code and reason) goes back to the service.
    await until(() => heard.events.some((e) => JSON.stringify(e) === JSON.stringify(["close", 4001, "asked"])));
    const byClient = await opened(`${url}/ws`);
    const second = closed(byClient);
    byClient.close(4002, "mine");
    expect(await second).toEqual([4002, "mine"]);
    await until(() => heard.events.some((e) => JSON.stringify(e) === JSON.stringify(["close", 4002, "mine"])));
    // A client whose connection just drops drops the service's too.
    const raw = await rawHandshake(Number(new URL(url).port), "/ws", [
      "host: x",
      "connection: upgrade",
      "upgrade: websocket",
      "sec-websocket-version: 13",
      `sec-websocket-key: ${KEY}`,
    ]);
    raw.socket.destroy();
    await until(() => heard.events.filter((e) => (e as unknown[])[0] === "close").length === 3);
  });

  test("websocket_pings_and_pongs_pass_both_ways", async () => {
    const { heard, url } = setUp();
    const ws = await opened(`${url}/ws`);
    const pongs: number[][] = [];
    const pings: number[][] = [];
    ws.addEventListener("pong" as never, (event: { data: ArrayBuffer }) => pongs.push(bytes(event.data)));
    ws.addEventListener("ping" as never, (event: { data: ArrayBuffer }) => pings.push(bytes(event.data)));
    (ws as unknown as { ping(data: Uint8Array): void }).ping(new Uint8Array([1, 2, 3]));
    await until(() => heard.events.some((e) => JSON.stringify(e) === JSON.stringify(["ping", [1, 2, 3]])));
    ws.send("ping-me");
    await until(() => pings.length === 1);
    expect(pings).toEqual([[7, 7]]);
    await until(() => heard.events.some((e) => JSON.stringify(e) === JSON.stringify(["pong", [7, 7]])));
    await Bun.sleep(100);
    // Bun answers the client's ping itself; the service's own pong to it is not passed on a second time.
    expect(pongs).toEqual([[1, 2, 3]]);
    ws.close();
  });

  test("a_slow_websocket_client_holds_the_service_back", async () => {
    const { heard, url } = setUp();
    const raw = await rawHandshake(Number(new URL(url).port), "/ws?flood", [
      "host: x",
      "connection: upgrade",
      "upgrade: websocket",
      "sec-websocket-version: 13",
      `sec-websocket-key: ${KEY}`,
    ]);
    // The client reads nothing for a while: the service must not get all 64 MiB out.
    await Bun.sleep(1500);
    const held = heard.flooded;
    expect(held).toBeLessThan(32);
    let received = raw.rest.length;
    raw.socket.on("data", (chunk: Buffer) => {
      received += chunk.length;
    });
    raw.socket.resume();
    await until(() => received >= 64 * MiB, 20_000);
    expect(heard.flooded).toBe(64);
    raw.socket.destroy();
  });

  test("a_service_that_ends_while_its_client_is_slow_gets_everything_to_the_client_first", async () => {
    // The service sends 16 MiB and ends its connection without a close frame. The byte tunnel passed every byte
    // on, then ended the client's connection; the relay ends it once Bun's `drain` says the client took the rest.
    const frame = new Uint8Array(10 + MiB).fill(9);
    frame.set([0x82, 127]);
    new DataView(frame.buffer).setBigUint64(2, BigInt(MiB));
    const ending = createServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n");
        for (let i = 0; i < 16; i += 1) socket.write(frame);
        socket.end();
      });
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => ending.once("listening", resolve));
    const proxy = proxyTo((ending.address() as { port: number }).port);
    servers.push(proxy, { stop: () => ending.close() });
    const raw = await rawHandshake(proxy.port ?? 0, "/ws", [
      "host: x",
      "connection: upgrade",
      "upgrade: websocket",
      "sec-websocket-version: 13",
      `sec-websocket-key: ${KEY}`,
    ]);
    expect(raw.head).toStartWith("HTTP/1.1 101 ");
    // The client reads nothing for a while, so the relay is backed up when the service's connection ends.
    await Bun.sleep(1000);
    let received = raw.rest.length;
    let ended = false;
    raw.socket.on("data", (chunk: Buffer) => {
      received += chunk.length;
    });
    raw.socket.on("close", () => {
      ended = true;
    });
    raw.socket.resume();
    await until(() => ended, 20_000);
    expect(received).toBe(16 * (10 + MiB));
  }, 30_000);

  test("a_websocket_service_that_does_not_read_cannot_fill_the_server", async () => {
    // A service that switches and then never reads. Bun 1.4.3 cannot pause a client's socket, so past
    // `MAX_UNSENT_BYTES` the client is closed with 1013 instead of buffering without end.
    const silent = createServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n");
        socket.pause();
      });
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => silent.once("listening", resolve));
    const port = (silent.address() as { port: number }).port;
    const proxy = proxyTo(port);
    servers.push(proxy, { stop: () => silent.close() });
    const ws = await opened(`ws://127.0.0.1:${proxy.port}/ws`);
    const end = closed(ws);
    const chunk = new Uint8Array(MiB);
    for (let i = 0; i < 96; i += 1) ws.send(chunk);
    expect((await end)[0]).toBe(1013);
  });

  test("the_client_s_101_carries_the_service_s_headers_and_what_the_server_s_layers_add", async () => {
    // Rust gave the client the service's `101` (its `date` included) through the server's layers: `stamp` put
    // `x-omz-version` on it (replacing the service's), the hostnames front its own headers.
    const switching = createServer((socket) => {
      socket.once("data", () =>
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n" +
            "sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\ndate: Mon, 01 Jan 2024 00:00:00 GMT\r\n" +
            "x-omz-version: 0.0.0-service\r\nx-svc: 1\r\n\r\n",
        ),
      );
      socket.on("error", () => {});
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => switching.once("listening", resolve));
    const app = proxyApp((switching.address() as { port: number }).port);
    const proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request, server) =>
        app.fetch(request, { server, upgradeHeaders: () => ({ "x-omz-public-url": "https://work.test" }) }),
      websocket: websocket as never,
    });
    servers.push(proxy, { stop: () => switching.close() });
    const raw = await rawHandshake(proxy.port ?? 0, "/ws", [
      "host: x",
      "connection: upgrade",
      "upgrade: websocket",
      "sec-websocket-version: 13",
      `sec-websocket-key: ${KEY}`,
    ]);
    raw.socket.destroy();
    const lines = raw.head.toLowerCase().split("\r\n");
    const named = (name: string): string[] => lines.filter((line) => line.startsWith(`${name}:`));
    expect(raw.head).toStartWith("HTTP/1.1 101 ");
    expect(named("date")).toEqual(["date: mon, 01 jan 2024 00:00:00 gmt"]);
    expect(named("x-omz-version")).toEqual([`x-omz-version: ${VERSION.toLowerCase()}`]);
    expect(named("x-omz-public-url")).toEqual(["x-omz-public-url: https://work.test"]);
    expect(named("x-svc")).toEqual(["x-svc: 1"]);
    // Bun writes these three itself; the service's lines are left out rather than doubled.
    expect(named("connection")).toEqual(["connection: upgrade"]);
    expect(named("upgrade")).toEqual(["upgrade: websocket"]);
    expect(named("sec-websocket-accept")).toEqual(["sec-websocket-accept: s3pplmbitxaq9kygzzhzrbk+xoo="]);
  });

  test("a_refused_upgrade_answers_the_client_as_the_service_did", async () => {
    const { url } = setUp();
    const raw = await rawHandshake(Number(new URL(url).port), "/refuse", [
      "host: x",
      "connection: upgrade",
      "upgrade: websocket",
      "sec-websocket-version: 13",
      `sec-websocket-key: ${KEY}`,
      "x-request-id: req-3",
    ]);
    expect(raw.head).toStartWith("HTTP/1.1 403 ");
    expect(raw.head.toLowerCase()).toContain("x-why: no\r\n");
    expect(raw.head.toLowerCase()).toContain("x-request-id: req-3\r\n");
    let body = raw.rest;
    raw.socket.on("data", (chunk: Buffer) => {
      body += chunk.toString("latin1");
    });
    raw.socket.resume();
    await until(() => body.includes("true}"));
    expect(body).toContain('{"refused":true}');
    raw.socket.destroy();
  });

  test("other_upgrades_reach_the_service_as_plain_requests", async () => {
    const { url } = setUp();
    const proxyUrl = url.replace("ws://", "http://");
    const answer = await fetch(`${proxyUrl}/echo`, { headers: { connection: "upgrade", upgrade: "h2c" } });
    expect(answer.status).toBe(200);
    const seen = ((await answer.json()) as { headers: Record<string, string> }).headers;
    expect(seen["upgrade"]).toBeUndefined();
    // hyper added no `connection` header of its own (Bun's `fetch` used to add `keep-alive`).
    expect(seen["connection"]).toBeUndefined();
    // A service that switches anyway cannot be spliced to the client: 502.
    const switching = createServer((socket) => {
      socket.once("data", () => socket.end("HTTP/1.1 101 Switching Protocols\r\nupgrade: echo\r\nconnection: upgrade\r\n\r\n"));
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => switching.once("listening", resolve));
    const proxy = proxyTo((switching.address() as { port: number }).port);
    servers.push(proxy, { stop: () => switching.close() });
    const raw = await rawHandshake(proxy.port ?? 0, "/x", ["host: x", "connection: upgrade", "upgrade: echo"]);
    expect(raw.head).toStartWith("HTTP/1.1 502 ");
    raw.socket.destroy();
  });

  test("an_upgrade_to_a_closed_port_is_service_unreachable", async () => {
    const closedPort = createServer().listen(0, "127.0.0.1");
    await new Promise((resolve) => closedPort.once("listening", resolve));
    const port = (closedPort.address() as { port: number }).port;
    closedPort.close();
    const proxy = proxyTo(port);
    servers.push(proxy);
    const raw = await rawHandshake(proxy.port ?? 0, "/ws", [
      "host: x",
      "connection: upgrade",
      "upgrade: websocket",
      "sec-websocket-version: 13",
      `sec-websocket-key: ${KEY}`,
    ]);
    expect(raw.head).toStartWith("HTTP/1.1 502 ");
    raw.socket.destroy();
  });

  test("service_frames_reach_the_client_whole_across_writes_lengths_and_fragments", async () => {
    // Frames cover every length encoding. Each frame is split across three writes.
    // A text message arrives in two fragments, with a ping between them and "é" split across them.
    // After the client's pong returns, the service closes.
    const sizes = [0, 5, 125, 126, 65_535, 65_536, 70_000];
    const service = await switchingService(async (socket) => {
      for (const size of sizes) {
        const frame = serviceFrame(0x82, counting(size));
        const cut = Math.floor(frame.length / 2);
        for (const piece of [frame.subarray(0, 1), frame.subarray(1, cut), frame.subarray(cut)]) {
          socket.write(piece);
          await Bun.sleep(5);
        }
      }
      socket.write(
        Buffer.concat([
          serviceFrame(0x01, Buffer.from([0x68, 0xc3])),
          serviceFrame(0x89, Buffer.from([7])),
          serviceFrame(0x80, Buffer.from([0xa9, 0x21])),
        ]),
      );
      await new Promise((resolve) => socket.once("data", resolve));
      socket.write(serviceFrame(0x88, Buffer.from([0x03, 0xe8, ...Buffer.from("bye")])));
    });
    const proxy = proxyTo(service.port);
    servers.push(proxy);
    const client = listening(proxy.port ?? 0);
    expect(await client.end).toEqual([1000, "bye"]);
    expect(client.seen).toEqual([...sizes.map((size) => [...counting(size)]), ["ping", [7]], "hé!"]);
    // Bun's client answered the ping and close frames. The relay passed both to the service, masked as client frames.
    // The service-side ws reader requires every client frame to be masked.
    const conn = service.conns[0];
    if (conn === undefined) throw new Error("no connection");
    await conn.closed;
    const got = Buffer.from(conn.received(), "latin1");
    const heard: unknown[] = [];
    const reader = new Receiver({ isServer: true });
    reader.on("pong", (data) => heard.push(["pong", [...data]]));
    reader.on("conclude", (code, reason) => heard.push(["close", code, reason.toString()]));
    reader.on("error", (error) => heard.push(["error", error.message]));
    reader.write(got.subarray(got.indexOf("\r\n\r\n") + 4));
    expect(heard).toEqual([
      ["pong", [7]],
      ["close", 1000, "bye"],
    ]);
  });

  test("a_service_frame_that_breaks_the_protocol_fails_the_client_with_ws_s_close_code", async () => {
    // The Rust proxy spliced these frames through, and the client's WebSocket failed on them.
    // Here, ws's `Receiver` detects protocol errors, uses RFC 6455's code and drops the service connection.
    // The previous relay reader failed the first four the same way and the last with 1002, and passed the others on.
    const cases: [string, Buffer, number][] = [
      ["text that is not UTF-8", serviceFrame(0x81, Buffer.from([0xc3, 0x28])), 1007],
      ["an unknown opcode", serviceFrame(0x83, Buffer.from("x")), 1002],
      ["a continuation without a message", serviceFrame(0x80, Buffer.from("x")), 1002],
      [
        "a new message inside a fragmented one",
        Buffer.concat([serviceFrame(0x01, Buffer.from("a")), serviceFrame(0x81, Buffer.from("b"))]),
        1002,
      ],
      ["a masked frame", Buffer.from([0x81, 0x82, 1, 2, 3, 4, 0x68 ^ 1, 0x69 ^ 2]), 1002],
      ["a reserved bit without an extension", serviceFrame(0xc1, Buffer.from("x")), 1002],
      ["a ping over 125 bytes", serviceFrame(0x89, new Uint8Array(126)), 1002],
      ["a ping in fragments", serviceFrame(0x09, Buffer.from("x")), 1002],
      ["a close frame with a one-byte body", serviceFrame(0x88, Buffer.from([0x03])), 1002],
      ["a close code that may not go on the wire", serviceFrame(0x88, Buffer.from([0x03, 0xec])), 1002],
      ["a close reason that is not UTF-8", serviceFrame(0x88, Buffer.from([0x03, 0xe8, 0xc3, 0x28])), 1007],
      ["a length past 2^53 - 1", Buffer.from([0x82, 127, 0, 0x20, 0, 0, 0, 0, 0, 0]), 1009],
    ];
    for (const [what, frame, code] of cases) {
      const service = await switchingService((socket) =>
        socket.write(Buffer.concat([serviceFrame(0x81, Buffer.from("before")), frame])),
      );
      const proxy = proxyTo(service.port);
      servers.push(proxy);
      const client = listening(proxy.port ?? 0);
      expect([what, await client.end, client.seen]).toEqual([what, [code, ""], ["before"]]);
      await service.conns[0]?.closed;
    }
  });
});

// Plain requests end to end: a client writes raw HTTP/1.1 to the proxy behind `Bun.serve`.
// A fake service on raw TCP records every byte it receives.
// Each request uses its own hyper `http1` connection, so these are the bytes hyper wrote.

/** One connection to a raw fake service. */
interface Conn {
  socket: Socket;
  /** Everything received so far, as latin1. */
  received(): string;
  /** The request head, once it has arrived. */
  head: Promise<string>;
  /** The connection closed. */
  closed: Promise<void>;
}

/** A fake service on raw TCP: `answer` runs for each connection it takes. */
async function rawService(answer: (conn: Conn) => void): Promise<{ port: number; conns: Conn[] }> {
  const conns: Conn[] = [];
  const server = createServer((socket) => {
    let got = Buffer.alloc(0);
    const head = Promise.withResolvers<string>();
    const gone = Promise.withResolvers<void>();
    const conn: Conn = { socket, received: () => got.toString("latin1"), head: head.promise, closed: gone.promise };
    socket.on("data", (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      const end = got.indexOf("\r\n\r\n");
      if (end !== -1) head.resolve(got.subarray(0, end + 4).toString("latin1"));
    });
    socket.on("error", () => {});
    socket.on("close", () => gone.resolve());
    conns.push(conn);
    answer(conn);
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  servers.push({ stop: () => server.close() });
  return { port: (server.address() as { port: number }).port, conns };
}

/** A raw client of the proxy: what it has read, and whether the proxy closed the connection. */
interface Client {
  socket: Socket;
  text(): string;
  closed: Promise<void>;
}

function rawClient(port: number, request: string | Buffer): Client {
  const socket = connect(port, "127.0.0.1");
  const chunks: string[] = [];
  const gone = Promise.withResolvers<void>();
  const client: Client = { socket, text: () => chunks.join(""), closed: gone.promise };
  socket.on("data", (chunk: Buffer) => chunks.push(chunk.toString("latin1")));
  socket.on("error", () => {});
  socket.on("close", () => gone.resolve());
  socket.write(request);
  return client;
}

/** Answers `text` once the request head arrives. Closes the socket when `close` is true. */
function answering(text: string, close = false): (conn: Conn) => void {
  return (conn) => {
    void conn.head.then(() => {
      if (close) conn.socket.end(text);
      else conn.socket.write(text);
    });
  };
}

/** The head and the decoded body of a chunked answer the client read. */
function dechunk(body: string): string {
  let out = "";
  let rest = body;
  for (;;) {
    const line = rest.indexOf("\r\n");
    const size = Number.parseInt(rest.slice(0, line), 16);
    if (size === 0) return out;
    out += rest.slice(line + 2, line + 2 + size);
    rest = rest.slice(line + 2 + size + 2);
  }
}

function bodyOf(text: string): string {
  return text.slice(text.indexOf("\r\n\r\n") + 4);
}

/**
 * Asserts the request line, each header once, and the body received by the service.
 * Header order is unspecified except that headers named in `order` must appear in that order.
 */
function expectRequest(received: string, line: string, headers: string[], body: string, order: string[] = []): void {
  const end = received.indexOf("\r\n\r\n");
  const [first, ...lines] = received.slice(0, end).split("\r\n");
  expect(first).toBe(line);
  expect(lines.toSorted()).toEqual(headers.toSorted());
  expect(lines.filter((l) => order.includes(l))).toEqual(order);
  expect(received.slice(end + 4)).toBe(body);
}

/** The forwarding header lines of `forwarded`. */
function forwardedLines(port: number, host = "x"): string[] {
  return forwarded(port, host).split("\r\n").filter((l) => l !== "");
}

/** An answer as any HTTP/1.1 client reads it, whichever framing the server chose. */
interface Read {
  status: number;
  /** Header lines as `[name, value]`, names lower-case, in the order they came. */
  headers: [string, string][];
  /** The body with its framing taken off. */
  body: string;
  /** The body ended where its framing says it ends (a cut chunked or `content-length` body has not). */
  complete: boolean;
}

function readAnswer(text: string): Read {
  const status = Number(text.slice(0, text.indexOf("\r\n")).split(" ")[1]);
  const end = text.indexOf("\r\n\r\n");
  // A head the connection cut before its end.
  if (end === -1) return { status, headers: [], body: "", complete: false };
  const lines = text.slice(0, end).split("\r\n").slice(1);
  const headers = lines.map((line): [string, string] => {
    const at = line.indexOf(":");
    return [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()];
  });
  const raw = text.slice(end + 4);
  const framing = (name: string): string | undefined => headers.find(([n]) => n === name)?.[1];
  if (framing("transfer-encoding")?.toLowerCase() === "chunked") {
    let body = "";
    let rest = raw;
    for (;;) {
      const line = rest.indexOf("\r\n");
      const size = line === -1 ? Number.NaN : Number.parseInt(rest.slice(0, line), 16);
      if (Number.isNaN(size)) return { status, headers, body, complete: false };
      if (size === 0) return { status, headers, body, complete: true };
      body += rest.slice(line + 2, line + 2 + size);
      if (rest.length < line + 2 + size + 2) return { status, headers, body, complete: false };
      rest = rest.slice(line + 2 + size + 2);
    }
  }
  const length = framing("content-length");
  if (length !== undefined) return { status, headers, body: raw.slice(0, Number(length)), complete: raw.length >= Number(length) };
  return { status, headers, body: raw, complete: true };
}

/**
 * Framing, hop-by-hop and the server's own headers, and the request id the proxy puts in: the ones the client's
 * answer does not take from the service.
 */
const NOT_PASSED = new Set(["content-length", "transfer-encoding", "connection", "keep-alive", "date", "x-request-id"]);

/** The client got the service's headers, `expected`, each once and in the service's order. */
function expectPassed(read: Read, expected: [string, string][]): void {
  expect(read.headers.filter(([name]) => !NOT_PASSED.has(name))).toEqual(expected);
}

/** `data` as one chunk of a chunked body. */
function chunkOf(data: string): string {
  return `${data.length.toString(16)}\r\n${data}\r\n`;
}

/** A raw client's GET of `/x` from the proxy at `port`, read once the proxy has closed the connection. */
async function get(port: number): Promise<Read> {
  const client = rawClient(port, "GET /x HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n");
  await client.closed;
  return readAnswer(client.text());
}

const OK = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok";

/** The forwarding headers every request below gets (`service_headers`), for the service at `port`. */
function forwarded(port: number, host = "x"): string {
  return `host: 127.0.0.1:${port}\r\nx-forwarded-proto: https\r\nx-forwarded-host: ${host}\r\nx-forwarded-for: 127.0.0.1\r\n`;
}

/** A listening socket that never accepts, with its backlog full: connecting to it hangs. */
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
  // Fill the accept queue. When a connection attempt stops completing, the kernel drops new SYNs.
  const fillers: Socket[] = [];
  for (let i = 0; i < 16; i += 1) {
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => {});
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
    close: () => {
      for (const socket of fillers) socket.destroy();
      libc.symbols.close(fd);
      libc.close();
    },
  };
}

/** The status and the body (the error message for a 502) of the proxy's answer when the service answers `answer`. */
async function statusOf(answer: string): Promise<[number, string]> {
  const service = await rawService(answering(answer, true));
  const response = await proxyApp(service.port).request("/x");
  return [response.status, response.status === 502 ? (await errorOf(response)).message : await response.text()];
}

async function errorOf(response: Response): Promise<{ code: string; message: string }> {
  return ((await response.json()) as { error: { code: string; message: string } }).error;
}

describe("proxy plain requests", () => {
  test("a request the service dropped before answering goes once more only where that is safe", async () => {
    // The first connection is dropped once its request head arrived, as a pod being replaced does; later ones answer.
    const { port, conns } = await rawService((conn) => {
      void conn.head.then(() => {
        if (conns.indexOf(conn) === 0) conn.socket.destroy();
        else conn.socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
      });
    });
    const proxy = proxyTo(port);
    servers.push(proxy);
    const fetched = await fetch(`http://127.0.0.1:${proxy.port}/again`);
    expect([fetched.status, await fetched.text(), conns.length]).toEqual([200, "ok", 2]);
    // A POST may have reached the service, so it is not sent twice.
    conns.length = 0;
    const post = await fetch(`http://127.0.0.1:${proxy.port}/once`, { method: "POST" });
    expect([post.status, conns.length]).toEqual([502, 1]);
  });

  test("requests_go_out_with_the_head_and_body_hyper_wrote", async () => {
    const { port, conns } = await rawService(answering(OK));
    const proxy = proxyTo(port);
    servers.push(proxy);
    const exchange = async (request: string): Promise<string> => {
      const client = rawClient(proxy.port ?? 0, request);
      await client.closed;
      const conn = conns.at(-1);
      if (conn === undefined) throw new Error("no connection");
      await conn.closed;
      client.socket.destroy();
      return conn.received();
    };
    const close = "connection: close\r\n";
    const ours = (id: string, host = "x"): string[] => [`x-request-id: ${id}`, "x-omz-actor: tok", ...forwardedLines(port, host)];
    // Bun.serve sorts the client's headers and joins repeated ones before handing them over.
    // The proxy-added headers follow. It sends no client-library `accept`, `user-agent` or `connection` headers.
    expectRequest(
      await exchange(
        "GET /echo?x=1 HTTP/1.1\r\nHost: work.example.com\r\nZeta: 1\r\nAccept: a\r\nAccept: b\r\n" +
          "Cookie: omz_session=s; theme=dark\r\nX-Request-Id: req-1\r\nAuthorization: Bearer x\r\nUser-Agent: raw\r\n" +
          close +
          "\r\n",
      ),
      "GET /echo?x=1 HTTP/1.1",
      ["accept: a, b", "user-agent: raw", "zeta: 1", "cookie: theme=dark", ...ours("req-1", "work.example.com")],
      "",
      ["accept: a, b", "user-agent: raw", "zeta: 1"],
    );
    // A body of known size: the client's `content-length`, the body as it came.
    expectRequest(
      await exchange(
        `POST /up HTTP/1.1\r\nhost: x\r\ncontent-type: text/plain\r\nx-request-id: r2\r\ncontent-length: 5\r\n${close}\r\nhello`,
      ),
      "POST /up HTTP/1.1",
      ["content-length: 5", "content-type: text/plain", ...ours("r2")],
      "hello",
      ["content-length: 5", "content-type: text/plain"],
    );
    // A chunked body: `transfer-encoding: chunked`, the body chunked.
    const letters = "abcdefghijklmnopqrstuvwxyz";
    const chunked = await exchange(
      `POST /up HTTP/1.1\r\nhost: x\r\nx-request-id: r3\r\ntransfer-encoding: chunked\r\n${close}\r\n1a\r\n${letters}\r\n0\r\n\r\n`,
    );
    expectRequest(chunked, "POST /up HTTP/1.1", [...ours("r3"), "transfer-encoding: chunked"], bodyOf(chunked));
    // hyper wrote chunk sizes in upper-case hex (`ChunkSize`: `{len:X}`, "1A"); node:http writes them in lower
    // case ("1a"). Both are the same size to any HTTP/1.1 reader (RFC 9112 §7.1: HEXDIG is case-insensitive).
    expect(bodyOf(chunked)).toMatch(/^([0-9a-f]+\r\n[a-z]+\r\n)+0\r\n\r\n$/);
    expect(dechunk(bodyOf(chunked))).toBe(letters);
    // `content-length: 0`: the header as it came, no body; no framing header when there is no body at all.
    expectRequest(
      await exchange(`POST /up HTTP/1.1\r\nhost: x\r\nx-request-id: r4\r\ncontent-length: 0\r\n${close}\r\n`),
      "POST /up HTTP/1.1",
      ["content-length: 0", ...ours("r4")],
      "",
    );
    expectRequest(
      await exchange(`DELETE /up HTTP/1.1\r\nhost: x\r\nx-request-id: r5\r\n${close}\r\n`),
      "DELETE /up HTTP/1.1",
      ours("r5"),
      "",
    );
    // No body and no length on a method that may carry one: hyper added nothing. node:http would add
    // `Content-Length: 0` but for `useChunkedEncodingByDefault = false` (set by core's `Exchange`): this fails
    // loudly should Bun's node:http stop honouring it.
    for (const method of ["POST", "PUT", "PATCH", "PURGE"]) {
      expectRequest(
        await exchange(`${method} /up HTTP/1.1\r\nhost: x\r\nx-request-id: r9\r\n${close}\r\n`),
        `${method} /up HTTP/1.1`,
        ours("r9"),
        "",
      );
    }
    // A chunked body on `GET`: hyper sent neither the body nor a framing header (`Client::set_length`).
    expectRequest(
      await exchange(
        `GET /up HTTP/1.1\r\nhost: x\r\nx-request-id: r6\r\ntransfer-encoding: chunked\r\n${close}\r\n3\r\nabc\r\n0\r\n\r\n`,
      ),
      "GET /up HTTP/1.1",
      ours("r6"),
      "",
    );
  });

  test("websocket_handshakes_go_out_with_the_head_hyper_wrote", async () => {
    const { port, conns } = await rawService(answering("HTTP/1.1 403 Forbidden\r\ncontent-length: 2\r\n\r\nno", true));
    const proxy = proxyTo(port);
    servers.push(proxy);
    const client = rawClient(
      proxy.port ?? 0,
      "GET /ws?x=1 HTTP/1.1\r\nhost: work.example.com\r\nconnection: Upgrade\r\nupgrade: websocket\r\n" +
        `sec-websocket-version: 13\r\nsec-websocket-key: ${KEY}\r\nsec-websocket-extensions: permessage-deflate\r\n` +
        "origin: https://o\r\nx-request-id: r10\r\n\r\n",
    );
    await conns[0]?.closed;
    await until(() => client.text().includes("no"));
    client.socket.destroy();
    expect(client.text()).toStartWith("HTTP/1.1 403 ");
    // `connection: upgrade` set, `upgrade` kept; the extension offer left out.
    const passed = ["origin: https://o", `sec-websocket-key: ${KEY}`, "sec-websocket-version: 13", "upgrade: websocket"];
    expectRequest(
      conns[0]?.received() ?? "",
      "GET /ws?x=1 HTTP/1.1",
      [...passed, "connection: upgrade", "x-request-id: r10", "x-omz-actor: tok", ...forwardedLines(port, "work.example.com")],
      "",
      passed,
    );
  });

  test("requests_made_in_process_go_out_as_hyper_sent_an_in_memory_body", async () => {
    const { port, conns } = await rawService(answering(OK));
    // An in-memory body (`Body::from(..)` in the MCP server): `content-length` added.
    const answer = await proxyApp(port).request("/in", { method: "POST", body: "hi", headers: { "x-request-id": "r7" } });
    expect(await answer.text()).toBe("ok");
    await conns[0]?.closed;
    expectRequest(
      conns[0]?.received() ?? "",
      "POST /in HTTP/1.1",
      ["x-request-id: r7", "x-omz-actor: tok", `host: 127.0.0.1:${port}`, "x-forwarded-proto: https", "content-length: 2"],
      "hi",
    );
    // The target as given: `http::Uri` kept `..` and `\`, and so did hyper (Bun's URL parser would resolve them).
    const raw = await proxyApp(port, undefined, "/ui/../a\\b?q=/../").request("/ignored", { headers: { "x-request-id": "r8" } });
    expect(raw.status).toBe(200);
    await conns[1]?.closed;
    expect(conns[1]?.received()).toStartWith("GET /ui/../a\\b?q=/../ HTTP/1.1\r\n");
  });

  test("an_early_answer_does_not_cut_the_request_body_short", async () => {
    // hyper kept writing the body after the answer came, and closed the connection once both were done.
    const { port, conns } = await rawService(answering(OK));
    let part = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await Bun.sleep(30);
        part += 1;
        controller.enqueue(new TextEncoder().encode(`part${part};`));
        if (part === 6) controller.close();
      },
    });
    const answer = await proxyApp(port).request("/up", {
      method: "POST",
      body,
      headers: { "content-length": "36", "x-request-id": "r11" },
      duplex: "half",
    } as RequestInit);
    expect(await answer.text()).toBe("ok");
    expect(part).toBeLessThan(6);
    await conns[0]?.closed;
    expect(bodyOf(conns[0]?.received() ?? "")).toBe("part1;part2;part3;part4;part5;part6;");
  });

  test("a_service_that_never_takes_the_connection_is_a_timeout", async () => {
    const hole = await blackhole();
    try {
      const started = performance.now();
      // `CONNECT_TIMEOUT` is 10 s; the test passes a shorter limit.
      const answer = await proxyApp(hole.port, { connectMs: 300, responseMs: 300_000 }).request("/x");
      const took = performance.now() - started;
      expect(answer.status).toBe(502);
      expect(await errorOf(answer)).toMatchObject({
        code: "service_unreachable",
        message: "the service did not answer in time",
      });
      expect(took).toBeGreaterThanOrEqual(250);
      expect(took).toBeLessThan(3000);
    } finally {
      hole.close();
    }
  });

  test("a_service_that_does_not_answer_in_time_is_a_timeout_and_loses_its_connection", async () => {
    const { port, conns } = await rawService(() => {});
    // `RESPONSE_TIMEOUT` is 300 s; the test passes a shorter limit.
    const answer = await proxyApp(port, { connectMs: 10_000, responseMs: 300 }).request("/x");
    expect(answer.status).toBe(502);
    expect(await errorOf(answer)).toMatchObject({ code: "service_unreachable", message: "the service did not answer in time" });
    await conns[0]?.closed;
    // A refused connection names the address.
    const gone = createServer().listen(0, "127.0.0.1");
    await new Promise((resolve) => gone.once("listening", resolve));
    const closedPort = (gone.address() as { port: number }).port;
    gone.close();
    const refused = await proxyApp(closedPort).request("/x");
    expect(refused.status).toBe(502);
    expect((await errorOf(refused)).message).toBe(`cannot connect to the service at 127.0.0.1:${closedPort}`);
  });

  test("a_content_length_answer_reaches_the_client_with_its_status_headers_and_bytes", async () => {
    // Head and body together, the body a moment after the head, and a body still on its way when Bun first reads
    // it. The server frames the answer as it chooses; the client reads the same status, headers and bytes.
    const together = await rawService(answering("HTTP/1.1 200 OK\r\nx-one: 1\r\ncontent-length: 11\r\n\r\nhello world"));
    const apart = await rawService((conn) => {
      void conn.head.then(async () => {
        conn.socket.write("HTTP/1.1 200 OK\r\nx-one: 1\r\ncontent-length: 11\r\n\r\n");
        await Bun.sleep(100);
        conn.socket.write("hello world");
      });
    });
    const slow = await rawService((conn) => {
      void conn.head.then(async () => {
        conn.socket.write("HTTP/1.1 200 OK\r\nx-one: 1\r\ncontent-length: 11\r\n\r\nhello");
        await Bun.sleep(150);
        conn.socket.write(" world");
      });
    });
    for (const service of [together, apart, slow]) {
      const proxy = proxyTo(service.port);
      servers.push(proxy);
      const read = await get(proxy.port ?? 0);
      expect(read.status).toBe(200);
      expectPassed(read, [["x-one", "1"]]);
      expect(read.body).toBe("hello world");
      expect(read.complete).toBe(true);
    }
    // A body that arrived whole goes out from memory, and keeps the service's content type, even an empty one.
    for (const type of ["text/plain", ""]) {
      const typed = await rawService(answering(`HTTP/1.1 200 OK\r\ncontent-type: ${type}\r\nx-one: 1\r\ncontent-length: 11\r\n\r\nhello world`));
      const proxy = proxyTo(typed.port);
      servers.push(proxy);
      const read = await get(proxy.port ?? 0);
      expect(read.status).toBe(200);
      expectPassed(read, [["content-type", type], ["x-one", "1"]]);
      expect(read.body).toBe("hello world");
      expect(read.complete).toBe(true);
    }
  });

  test("chunked_and_close_delimited_answers_reach_the_client_with_their_status_headers_and_bytes", async () => {
    const streaming = await rawService((conn) => {
      void conn.head.then(async () => {
        conn.socket.write("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\nx-two: 2\r\n\r\n6\r\nhello \r\n");
        await Bun.sleep(100);
        conn.socket.write("5\r\nworld\r\n0\r\n\r\n");
      });
    });
    const small = await rawService(answering("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2\r\nhi\r\n0\r\n\r\n"));
    const empty = await rawService(answering("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\nx-e: 0\r\n\r\n0\r\n\r\n"));
    const unframed = await rawService(answering("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\n\r\nuntil the end", true));
    for (const [service, headers, expected] of [
      [streaming, [["x-two", "2"]], "hello world"],
      [small, [], "hi"],
      [empty, [["x-e", "0"]], ""],
      [unframed, [["content-type", "text/plain"]], "until the end"],
    ] as const) {
      const proxy = proxyTo(service.port);
      servers.push(proxy);
      const read = await get(proxy.port ?? 0);
      expect(read.status).toBe(200);
      expectPassed(read, headers.map(([name, value]): [string, string] => [name, value]));
      expect(read.body).toBe(expected);
      expect(read.complete).toBe(true);
    }
  });

  test("a_streamed_answer_reaches_the_client_before_the_service_ends_it", async () => {
    // The answer streams without buffering.
    // The client reads the first event or part of a known-length body while the service holds back the rest.
    // The remaining bytes arrive after the service sends them and ends the response.
    const one = "data: one\n\n";
    const two = "data: two\n\n";
    const cases: [string, string, string][] = [
      ["HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n", chunkOf(one), `${chunkOf(two)}0\r\n\r\n`],
      [`HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: ${one.length + two.length}\r\n\r\n`, one, two],
    ];
    for (const [head, first, rest] of cases) {
      const release = Promise.withResolvers<void>();
      const service = await rawService((conn) => {
        void conn.head.then(async () => {
          conn.socket.write(head + first);
          await release.promise;
          conn.socket.write(rest);
        });
      });
      const proxy = proxyTo(service.port);
      servers.push(proxy);
      const client = rawClient(proxy.port ?? 0, "GET /events HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n");
      let ended = false;
      void client.closed.then(() => {
        ended = true;
      });
      try {
        await until(() => client.text().includes("data: one"), 3000);
        expect(client.text()).not.toContain("data: two");
        expect(ended).toBe(false);
      } finally {
        release.resolve();
      }
      await until(() => ended, 3000);
      const read = readAnswer(client.text());
      expect(read.status).toBe(200);
      expectPassed(read, [["content-type", "text/event-stream"]]);
      expect(read.body).toBe(one + two);
      expect(read.complete).toBe(true);
    }
  }, 15_000);

  test("a_slow_client_holds_the_service_back", async () => {
    let written = 0;
    const total = 64 * MiB;
    const { port } = await rawService((conn) => {
      void conn.head.then(async () => {
        conn.socket.write(`HTTP/1.1 200 OK\r\ncontent-length: ${total}\r\n\r\n`);
        const chunk = Buffer.alloc(MiB, 7);
        while (written < total && !conn.socket.destroyed) {
          const more = conn.socket.write(chunk);
          written += MiB;
          if (!more) {
            await new Promise<void>((resolve) => {
              const done = (): void => {
                conn.socket.removeListener("drain", done);
                conn.socket.removeListener("close", done);
                resolve();
              };
              conn.socket.on("drain", done);
              conn.socket.on("close", done);
            });
          }
        }
      });
    });
    const proxy = proxyTo(port);
    servers.push(proxy);
    const client = rawClient(proxy.port ?? 0, "GET /big HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n");
    client.socket.pause();
    // The client reads nothing for a while: the service must not get all 64 MiB out.
    await Bun.sleep(1500);
    expect(written).toBeLessThan(32 * MiB);
    let received = 0;
    client.socket.removeAllListeners("data");
    client.socket.on("data", (chunk: Buffer) => {
      received += chunk.length;
    });
    client.socket.resume();
    await until(() => written >= total && received >= total, 20_000);
    client.socket.destroy();
  }, 30_000);

  test("a_service_that_does_not_read_holds_the_client_s_body_back", async () => {
    const { port, conns } = await rawService((conn) => conn.socket.pause());
    let pulled = 0;
    const total = 64 * MiB;
    const chunk = new Uint8Array(MiB);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += MiB;
        controller.enqueue(chunk);
        if (pulled >= total) controller.close();
      },
    });
    const answer = proxyApp(port, { connectMs: 10_000, responseMs: 2500 }).request("/up", {
      method: "POST",
      body,
      headers: { "content-length": String(total) },
      duplex: "half",
    } as RequestInit);
    await Bun.sleep(1500);
    expect(pulled).toBeLessThan(32 * MiB);
    // Nothing answers: past the (shortened) `RESPONSE_TIMEOUT` the exchange ends, and the client's body with it.
    expect((await answer).status).toBe(502);
    const conn = conns[0];
    conn?.socket.resume();
    await conn?.closed;
    const stopped = pulled;
    await Bun.sleep(100);
    expect(pulled).toBe(stopped);
  }, 15_000);

  test("a_client_that_goes_away_closes_the_service_s_connection", async () => {
    // Before the answer: the handler's future was dropped with hyper's connection.
    const silent = await rawService(() => {});
    const proxy = proxyTo(silent.port);
    servers.push(proxy);
    const waiting = rawClient(proxy.port ?? 0, "GET /x HTTP/1.1\r\nhost: x\r\n\r\n");
    await until(() => silent.conns.length === 1);
    await silent.conns[0]?.head;
    waiting.socket.destroy();
    await silent.conns[0]?.closed;
    // In the middle of the body: hyper's server dropped the body, and with it the service's connection.
    const endless = await rawService(answering("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nfirst\r\n"));
    const second = proxyTo(endless.port);
    servers.push(second);
    const reading = rawClient(second.port ?? 0, "GET /x HTTP/1.1\r\nhost: x\r\n\r\n");
    await until(() => reading.text().includes("first"));
    reading.socket.destroy();
    await endless.conns[0]?.closed;
  });

  test("a_service_that_closes_mid_body_cuts_the_client_s_answer_short", async () => {
    // The body bytes before the break reach the client, then the answer is cut short, as hyper did.
    // That holds for a malformed chunk in the same packet as the good bytes, too.
    for (const [cut, data] of [
      ["HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\nhello", true],
      ["HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n", true],
      ["HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\nzz\r\n", true],
    ] as const) {
      const service = await rawService((conn) => {
        void conn.head.then(async () => {
          conn.socket.write(cut);
          await Bun.sleep(100);
          conn.socket.end();
        });
      });
      const proxy = proxyTo(service.port);
      servers.push(proxy);
      const client = rawClient(proxy.port ?? 0, "GET /x HTTP/1.1\r\nhost: x\r\n\r\n");
      // The proxy ends the client's connection without the end of the body.
      await client.closed;
      const read = readAnswer(client.text());
      expect(read.status).toBe(200);
      if (data) expect(read.body).toContain("hello");
      expect(read.complete).toBe(false);
    }
  });

  test("answers_without_a_body_and_informational_answers_reach_the_client_as_hyper_read_them", async () => {
    const service = await rawService((conn) => {
      void conn.head.then((head) => {
        if (head.startsWith("HEAD ")) conn.socket.write("HTTP/1.1 200 OK\r\ncontent-length: 42\r\nx-head: 1\r\n\r\n");
        else if (head.startsWith("GET /204")) conn.socket.write("HTTP/1.1 204 No Content\r\nx-none: 1\r\n\r\n");
        else if (head.startsWith("GET /304")) conn.socket.write("HTTP/1.1 304 Not Modified\r\netag: \"v1\"\r\n\r\n");
        else {
          conn.socket.write(
            "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nlink: </a.css>\r\n\r\n" +
              "HTTP/1.1 201 Created\r\ncontent-length: 4\r\n\r\ndone",
          );
        }
      });
    });
    const proxy = proxyTo(service.port);
    servers.push(proxy);
    const ask = async (request: string): Promise<string> => {
      const client = rawClient(proxy.port ?? 0, request);
      await client.closed;
      return client.text();
    };
    const head = await ask("HEAD /x HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n");
    expect(head.toLowerCase()).toContain("content-length: 42\r\n");
    expect(bodyOf(head)).toBe("");
    const none = await ask("GET /204 HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n");
    expect(none).toStartWith("HTTP/1.1 204 ");
    expect(none.toLowerCase()).toContain("x-none: 1\r\n");
    expect(bodyOf(none)).toBe("");
    const same = await ask("GET /304 HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n");
    expect(same).toStartWith("HTTP/1.1 304 ");
    expect(bodyOf(same)).toBe("");
    const informed = await ask("GET /later HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n");
    expect(informed).toStartWith("HTTP/1.1 201 ");
    expect(informed).not.toContain("Early Hints");
    expect(informed.toLowerCase()).not.toContain("link:");
    expect(bodyOf(informed)).toBe("done");
    for (const conn of service.conns) await conn.closed;
  });

  test("the_answer_s_headers_lose_the_hop_by_hop_ones_and_keep_the_service_s_order", async () => {
    // hyper's `HeaderMap::remove` was a swap-remove that moved the service's last header into the removed one's
    // place; here the hop-by-hop headers are left out and the rest keep the service's order.
    const service = await rawService(
      answering(
        "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nx-a: 1\r\nconnection: keep-alive\r\nx-b: 2\r\nkeep-alive: timeout=5\r\n" +
          "x-c: 3\r\nx-request-id: from-service\r\n\r\nok",
      ),
    );
    const proxy = proxyTo(service.port);
    servers.push(proxy);
    const client = rawClient(proxy.port ?? 0, "GET /x HTTP/1.1\r\nhost: x\r\nx-request-id: mine\r\nconnection: close\r\n\r\n");
    await client.closed;
    const read = readAnswer(client.text());
    expect(read.status).toBe(200);
    expect(read.body).toBe("ok");
    // The service's headers, in its order, without `connection: keep-alive` and `keep-alive`.
    expectPassed(read, [
      ["x-a", "1"],
      ["x-b", "2"],
      ["x-c", "3"],
    ]);
    expect(read.headers.filter(([name]) => name === "keep-alive")).toEqual([]);
    expect(read.headers.filter(([name, v]) => name === "connection" && v.toLowerCase() === "keep-alive")).toEqual([]);
    // The client's request id replaces the service's: once, with the client's value.
    expect(read.headers.filter(([name]) => name === "x-request-id")).toEqual([["x-request-id", "mine"]]);
  });

  test("answers_are_read_as_hyper_read_them_except_where_node_http_differs", async () => {
    const broken: [number, string] = [502, "HTTP exchange with the service failed"];
    // Refused by hyper and by node:http alike.
    for (const bad of [
      "HTTP/1.1 OK\r\n\r\n",
      "HTTP/2 200 OK\r\n\r\n",
      "HTTP/1.1  200 OK\r\n\r\n",
      "HTTP/1.1 099 Low\r\ncontent-length: 0\r\n\r\n",
      "HTTP/1.1 200 OK\r\ncontent-length: abc\r\n\r\n",
      "HTTP/1.1 200 OK\r\ncontent-length: 5, 6\r\n\r\nhello",
      "HTTP/1.1 200 OK\r\nx y: z\r\n\r\n",
      "HTTP/1.1 200 OK\r\nx: a\x01b\r\n\r\n",
      "HTTP/1.1 200 OK\r\nx: a\r\n b\r\n\r\n",
      // The head exceeds core's `MAX_HEADER_SIZE`, which is 480 KiB.
      // hyper's limit depended on read size: nominally 8192 + 4096 × 100 bytes, about 490 to 500 KiB on loopback.
      `HTTP/1.1 200 OK\r\nx: ${"y".repeat(MAX_HEADER_SIZE)}\r\ncontent-length: 0\r\n\r\n`,
      // TypeScript only: Fetch's `Response` cannot carry a status above 599 (hyper passed it on).
      "HTTP/1.1 600 Odd\r\ncontent-length: 0\r\n\r\n",
    ]) {
      expect(await statusOf(bad), JSON.stringify(bad.slice(0, 60))).toEqual(broken);
    }
    // Read by both: a reason-less status line, chunk extensions and trailers, a coding that is not chunked
    // (read to the end of the connection), no framing at all.
    expect(await statusOf("HTTP/1.1 200\r\ncontent-length: 2\r\n\r\nok")).toEqual([200, "ok"]);
    expect(await statusOf("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2;a=b\r\nok\r\n0\r\nx-t: 1\r\n\r\n")).toEqual([200, "ok"]);
    expect(await statusOf("HTTP/1.1 200 OK\r\ntransfer-encoding: gzip\r\n\r\nraw")).toEqual([200, "raw"]);
    expect(await statusOf("HTTP/1.1 200 OK\r\n\r\nuntil the end")).toEqual([200, "until the end"]);
    // Where node:http's parser (llhttp) and hyper's (httparse, `Client::decoder`) part ways, the TypeScript
    // behaviour is pinned here; hyper's is in each comment.
    // hyper refused a head with more than 100 headers (`DEFAULT_MAX_HEADERS`, TooManyHeaders: 502).
    expect((await statusOf(`HTTP/1.1 200 OK\r\n${"x: y\r\n".repeat(101)}content-length: 2\r\n\r\nok`))[0]).toBe(200);
    // hyper refused `transfer-encoding` on an HTTP/1.0 answer (`transfer_encoding_unexpected`: 502).
    expect(await statusOf("HTTP/1.0 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n")).toEqual([200, "ok"]);
    // hyper let `transfer-encoding` win over `content-length` and dropped the length (`Client::parse`).
    expect(await statusOf("HTTP/1.1 200 OK\r\ncontent-length: 9\r\ntransfer-encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n")).toEqual(broken);
    // hyper took agreeing lengths, in one line or several (`content_length_parse_all_values`).
    expect(await statusOf("HTTP/1.1 200 OK\r\ncontent-length: 2, 2\r\n\r\nok")).toEqual(broken);
    expect(await statusOf("HTTP/1.1 200 OK\r\ncontent-length: 2\r\ncontent-length: 2\r\n\r\nok")).toEqual(broken);
    // httparse took lines that end in a bare LF.
    expect(await statusOf("HTTP/1.1 200 OK\nx: y\ncontent-length: 2\n\nok")).toEqual(broken);
  });
});
