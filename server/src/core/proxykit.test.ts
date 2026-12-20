import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import net from "node:net";

import {
  type Answer,
  bodyOf,
  dial,
  Exchange,
  ExchangeError,
  type ExchangeInit,
  MAX_HEADER_SIZE,
  openUpstream,
  type OutBody,
  rawPairs,
  Receiver,
  receiverCloseCode,
  RETRY_WAIT_MS,
  sendAgain,
  Sender,
  setLength,
} from "./proxykit.ts";

const MIB = 1024 * 1024;
// The fast timeouts of the timing runs: 1 s to connect, 2 s for the answer's head.
const CONNECT_MS = 1000;
const ANSWER_MS = 2000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/// One connection to a raw upstream: what it received and whether it closed.
interface Conn {
  socket: net.Socket;
  chunks: Buffer[];
  received: number;
  closed: boolean;
}

function text(conn: Conn | undefined): string {
  return Buffer.concat(conn?.chunks ?? []).toString("latin1");
}

/// A raw upstream on 127.0.0.1: `onHead` runs once a connection's first request head has arrived.
async function upstream(onHead: (socket: net.Socket, conn: Conn) => unknown, keep = true) {
  const conns: Conn[] = [];
  const server = net.createServer((socket) => {
    const conn: Conn = { socket, chunks: [], received: 0, closed: false };
    conns.push(conn);
    let started = false;
    let head = "";
    socket.on("data", (chunk: Buffer) => {
      conn.received += chunk.length;
      if (keep) conn.chunks.push(chunk);
      if (started) return;
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      started = true;
      void Promise.resolve(onHead(socket, conn)).catch(() => socket.destroy());
    });
    socket.on("close", () => {
      conn.closed = true;
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  cleanups.push(() => {
    for (const conn of conns) conn.socket.destroy();
    server.close();
  });
  return { port, conns };
}

async function until(check: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) return false;
    await sleep(5);
  }
  return true;
}

async function exchange(port: number, init: Partial<ExchangeInit> = {}): Promise<Exchange> {
  const socket = await dial(["127.0.0.1"], port, CONNECT_MS);
  return new Exchange({
    socket,
    method: "GET",
    target: "/",
    headers: [],
    body: { kind: "none" },
    responseMs: ANSWER_MS,
    ...init,
  });
}

async function failure(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return Buffer.from(await new Response(stream).arrayBuffer()).toString("latin1");
}

function response(answer: Answer): IncomingMessage {
  expect(answer.kind).toBe("response");
  return answer.response;
}

function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/// A listening socket that never accepts, with its backlog full: connecting to it hangs.
async function blackhole(): Promise<number> {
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
  // Fill the accept queue because the kernel drops new SYNs when a connection attempt does not complete.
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
  cleanups.push(() => {
    for (const socket of fillers) socket.destroy();
    libc.symbols.close(fd);
    libc.close();
  });
  return port;
}

function kindOf(error: unknown): string {
  return error instanceof ExchangeError ? error.kind : `not an ExchangeError: ${String(error)}`;
}

// RESULT.md section 6, "Timing and backpressure", with the evidence's fast timeouts (connect 1 s, answer 2 s).
describe("timing and backpressure", () => {
  test("no answer: a timeout at the answer timeout, and the service's connection closed", async () => {
    const up = await upstream(() => undefined);
    const started = performance.now();
    const ex = await exchange(up.port, { target: "/t1" });
    const error = await failure(() => ex.answer);
    const seconds = (performance.now() - started) / 1000;
    expect(kindOf(error)).toBe("timeout");
    expect(seconds).toBeGreaterThan(1.9);
    expect(seconds).toBeLessThan(2.6);
    expect(await until(() => up.conns[0]?.closed === true, 1000)).toBe(true);
  });

  test("1xx then nothing: a timeout at the answer timeout", async () => {
    const up = await upstream((socket) => socket.write("HTTP/1.1 100 Continue\r\n\r\n"));
    const started = performance.now();
    const ex = await exchange(up.port, { target: "/t2" });
    const error = await failure(() => ex.answer);
    const seconds = (performance.now() - started) / 1000;
    expect(kindOf(error)).toBe("timeout");
    expect(seconds).toBeGreaterThan(1.9);
    expect(seconds).toBeLessThan(2.6);
  });

  test("a body that stalls past the answer timeout stays open (bodies have no timeout)", async () => {
    const up = await upstream((socket) => socket.write("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhello"));
    const ex = await exchange(up.port, { target: "/t3" });
    const answer = response(await ex.answer);
    const reader = bodyOf(answer, () => ex.abort()).getReader();
    const first = await reader.read();
    expect(Buffer.from(first.value ?? new Uint8Array()).toString()).toBe("hello");
    const next = await Promise.race([reader.read().then(() => "read"), sleep(3000).then(() => "still open")]);
    expect(next).toBe("still open");
    expect(up.conns[0]?.closed).toBe(false);
    ex.abort();
  });

  test("a service that never takes the connection: a timeout at the connect timeout", async () => {
    const port = await blackhole();
    const started = performance.now();
    const error = await failure(() => dial(["127.0.0.1"], port, CONNECT_MS));
    const seconds = (performance.now() - started) / 1000;
    expect(kindOf(error)).toBe("timeout");
    expect(seconds).toBeGreaterThan(0.9);
    expect(seconds).toBeLessThan(1.5);
  });

  test("a refused connection: a connect error", async () => {
    const port = await closedPort();
    const error = await failure(() => dial(["127.0.0.1"], port, CONNECT_MS));
    expect(kindOf(error)).toBe("connect");
    expect((error as ExchangeError & { cause: { code?: string } }).cause.code).toBe("ECONNREFUSED");
  });

  test("a slow client on a 64 MiB answer holds the service back, then gets all of it", async () => {
    let sent = 0;
    const up = await upstream(async (socket) => {
      socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${64 * MIB}\r\n\r\n`);
      const chunk = Buffer.alloc(256 * 1024, 0x61);
      for (let i = 0; i < 256 && !socket.destroyed; i += 1) {
        if (!socket.write(chunk)) await new Promise((resolve) => socket.once("drain", resolve));
        sent += chunk.length;
      }
    });
    const ex = await exchange(up.port, { target: "/b1" });
    const body = bodyOf(response(await ex.answer), () => ex.abort());
    await sleep(2000);
    const held = sent;
    let got = 0;
    for await (const chunk of body) got += chunk.length;
    expect(held).toBeLessThan(16 * MIB);
    expect(got).toBe(64 * MIB);
  });

  test("a slow service on a 64 MiB upload holds the client back, then gets all of it", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(256 * 1024).fill(0x62);
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulled >= 64 * MIB) {
            controller.close();
            return;
          }
          pulled += chunk.length;
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 },
    );
    const up = await upstream((socket) => {
      socket.pause();
    }, false);
    const headers: [string, string][] = [["content-length", String(64 * MIB)]];
    const body = setLength("PUT", headers, { kind: "stream", stream });
    const ex = await exchange(up.port, { method: "PUT", target: "/b2", headers, body, responseMs: 30_000 });
    await sleep(2000);
    const held = pulled;
    expect(held).toBeLessThan(16 * MIB);
    const conn = up.conns[0];
    if (conn === undefined) throw new Error("no connection");
    const head = conn.received;
    expect(head).toBeLessThan(16 * MIB);
    conn.socket.resume();
    expect(await until(() => conn.received >= 64 * MIB, 20_000)).toBe(true);
    conn.socket.write("HTTP/1.1 204 No Content\r\n\r\n");
    expect(response(await ex.answer).statusCode).toBe(204);
    expect(pulled).toBe(64 * MIB);
  });
});

describe("refused upgrades", () => {
  const refusal =
    "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer realm=\"x\"\r\nX-Reason: no token\r\nContent-Length: 6\r\n\r\ndenied";

  test("node:http: the caller gets the service's status, headers and body, and its connection closes", async () => {
    const up = await upstream((socket) => socket.write(refusal));
    const ex = await exchange(up.port, {
      target: "/ws",
      headers: [
        ["host", "service"],
        ["connection", "upgrade"],
        ["upgrade", "websocket"],
        ["sec-websocket-version", "13"],
        ["sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=="],
      ],
    });
    const answer = response(await ex.answer);
    expect(answer.statusCode).toBe(401);
    expect(rawPairs(answer.rawHeaders)).toEqual([
      ["www-authenticate", 'Bearer realm="x"'],
      ["x-reason", "no token"],
      ["content-length", "6"],
    ]);
    expect(await readAll(bodyOf(answer, () => ex.abort()))).toBe("denied");
    expect(await until(() => up.conns[0]?.closed === true, 1000)).toBe(true);
  });

  test("ws: the handshake comes back refused with the service's answer, and its connection closes", async () => {
    const up = await upstream((socket) => socket.write(refusal));
    const socket = await dial(["127.0.0.1"], up.port, CONNECT_MS);
    const { ws, handshake } = openUpstream({
      socket,
      url: `ws://127.0.0.1:${up.port}/ws`,
      headers: [["x-caller", "1"]],
      protocols: [],
      responseMs: ANSWER_MS,
      maxPayload: 0,
    });
    ws.on("error", () => undefined);
    const shake = await handshake;
    expect(shake.kind).toBe("refused");
    expect(shake.response.statusCode).toBe(401);
    expect(rawPairs(shake.response.rawHeaders)).toEqual([
      ["www-authenticate", 'Bearer realm="x"'],
      ["x-reason", "no token"],
      ["content-length", "6"],
    ]);
    expect(await readAll(bodyOf(shake.response, () => shake.response.destroy()))).toBe("denied");
    expect(await until(() => up.conns[0]?.closed === true, 1000)).toBe(true);
    expect(socket.destroyed).toBe(true);
  });

  test("ws: a refused answer whose body is cancelled closes the connection too", async () => {
    const up = await upstream((socket) => socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 100\r\n\r\npart"));
    const socket = await dial(["127.0.0.1"], up.port, CONNECT_MS);
    const { handshake } = openUpstream({
      socket,
      url: `ws://127.0.0.1:${up.port}/ws`,
      headers: [],
      protocols: [],
      responseMs: ANSWER_MS,
      maxPayload: 0,
    });
    const shake = await handshake;
    expect(shake.response.statusCode).toBe(403);
    await bodyOf(shake.response, () => shake.response.destroy()).cancel();
    expect(await until(() => up.conns[0]?.closed === true, 1000)).toBe(true);
  });

  test("ws: no answer is a timeout at the answer timeout, and the connection closes", async () => {
    const up = await upstream(() => undefined);
    const socket = await dial(["127.0.0.1"], up.port, CONNECT_MS);
    const started = performance.now();
    const { handshake } = openUpstream({
      socket,
      url: `ws://127.0.0.1:${up.port}/ws`,
      headers: [],
      protocols: [],
      responseMs: 300,
      maxPayload: 0,
    });
    expect(kindOf(await failure(() => handshake))).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(1000);
    expect(await until(() => up.conns[0]?.closed === true, 1000)).toBe(true);
  });

  test("ws: a caller that goes away ends the handshake", async () => {
    const up = await upstream(() => undefined);
    const socket = await dial(["127.0.0.1"], up.port, CONNECT_MS);
    const controller = new AbortController();
    const { handshake } = openUpstream({
      socket,
      url: `ws://127.0.0.1:${up.port}/ws`,
      headers: [],
      protocols: [],
      responseMs: ANSWER_MS,
      maxPayload: 0,
      signal: controller.signal,
    });
    controller.abort();
    expect(kindOf(await failure(() => handshake))).toBe("gone");
    expect(await until(() => up.conns[0]?.closed === true, 1000)).toBe(true);
  });
});

/// A WebSocket service sends `hello` after opening and echoes messages.
/// It pings after `ping me`, closes with code 4001 after `close me`, and records received pongs.
function wsService() {
  const pongs: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bun) {
      if (bun.upgrade(request, { headers: { "x-service": "yes" }, data: undefined })) return undefined;
      return new Response("not a websocket", { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.send("hello");
      },
      message(ws, message) {
        if (message === "ping me") ws.ping("p1");
        else if (message === "close me") ws.close(4001, "bye");
        else ws.send(message);
      },
      pong(_ws, data) {
        pongs.push(data.toString());
      },
    },
  });
  cleanups.push(() => void server.stop(true));
  return { port: server.port ?? 0, pongs };
}

type Event =
  | { kind: "message"; data: string; binary: boolean }
  | { kind: "ping"; data: string }
  | { kind: "close"; code: number; reason: string };

describe("successful upgrades", () => {
  test("ws client: echo, the service's ping relayed and not answered, close 4001", async () => {
    const service = wsService();
    const socket = await dial(["127.0.0.1"], service.port, CONNECT_MS);
    const { ws, handshake } = openUpstream({
      socket,
      url: `ws://127.0.0.1:${service.port}/chat`,
      headers: [["x-caller", "1"]],
      protocols: [],
      responseMs: ANSWER_MS,
      maxPayload: 0,
    });
    const events: Event[] = [];
    ws.on("message", (data, binary) => {
      events.push({ kind: "message", data: Buffer.from(data as Buffer).toString(), binary });
    });
    ws.on("ping", (data) => events.push({ kind: "ping", data: data.toString() }));
    ws.on("close", (code, reason) => events.push({ kind: "close", code, reason: reason.toString() }));
    ws.on("error", () => undefined);
    const shake = await handshake;
    expect(shake.kind).toBe("open");
    expect(shake.response.statusCode).toBe(101);
    expect(shake.response.headers["x-service"]).toBe("yes");
    expect(await until(() => events.length === 1)).toBe(true);
    ws.send("text");
    ws.send(new Uint8Array([1, 2, 3]));
    expect(await until(() => events.length === 3)).toBe(true);
    expect(events).toEqual([
      { kind: "message", data: "hello", binary: false },
      { kind: "message", data: "text", binary: false },
      { kind: "message", data: "\x01\x02\x03", binary: true },
    ]);
    ws.send("ping me");
    expect(await until(() => events.length === 4)).toBe(true);
    expect(events[3]).toEqual({ kind: "ping", data: "p1" });
    await sleep(200);
    expect(service.pongs).toEqual([]);
    ws.pong("p1");
    expect(await until(() => service.pongs.length === 1)).toBe(true);
    expect(service.pongs).toEqual(["p1"]);
    ws.send("close me");
    expect(await until(() => events.length === 5)).toBe(true);
    expect(events[4]).toEqual({ kind: "close", code: 4001, reason: "bye" });
  });

  test("node:http + Receiver/Sender on the switched connection: echo, ping, pong, close 4001", async () => {
    const service = wsService();
    const ex = await exchange(service.port, {
      target: "/chat",
      headers: [
        ["host", `127.0.0.1:${service.port}`],
        ["connection", "upgrade"],
        ["upgrade", "websocket"],
        ["sec-websocket-version", "13"],
        ["sec-websocket-key", randomBytes(16).toString("base64")],
      ],
    });
    const answer = await ex.answer;
    if (answer.kind !== "upgrade") throw new Error(`no upgrade: ${answer.response.statusCode}`);
    expect(answer.response.statusCode).toBe(101);
    expect(answer.response.headers["x-service"]).toBe("yes");
    const events: Event[] = [];
    const receiver = new Receiver({ isServer: false, maxPayload: 0 });
    receiver.on("message", (data, binary) => events.push({ kind: "message", data: data.toString(), binary }));
    receiver.on("ping", (data) => events.push({ kind: "ping", data: data.toString() }));
    receiver.on("conclude", (code, reason) => events.push({ kind: "close", code, reason: reason.toString() }));
    const sender = new Sender(answer.socket);
    if (answer.head.length > 0) receiver.write(answer.head);
    answer.socket.on("data", (chunk: Buffer) => receiver.write(chunk));
    answer.socket.resume();
    expect(await until(() => events.length === 1)).toBe(true);
    sender.send("text", { binary: false, fin: true, mask: true });
    sender.send(new Uint8Array([1, 2, 3]), { binary: true, fin: true, mask: true });
    expect(await until(() => events.length === 3)).toBe(true);
    expect(events).toEqual([
      { kind: "message", data: "hello", binary: false },
      { kind: "message", data: "text", binary: false },
      { kind: "message", data: "\x01\x02\x03", binary: true },
    ]);
    sender.send("ping me", { binary: false, fin: true, mask: true });
    expect(await until(() => events.length === 4)).toBe(true);
    expect(events[3]).toEqual({ kind: "ping", data: "p1" });
    sender.pong(Buffer.from("p1"), true);
    expect(await until(() => service.pongs.length === 1)).toBe(true);
    sender.send("close me", { binary: false, fin: true, mask: true });
    expect(await until(() => events.length === 5)).toBe(true);
    expect(events[4]).toEqual({ kind: "close", code: 4001, reason: "bye" });
    sender.close(4001, "bye", true);
    ex.abort();
  });

  test("receiverCloseCode gives the code ws fails a refused frame with", async () => {
    const code = async (bytes: number[]): Promise<number> => {
      const receiver = new Receiver({ isServer: false });
      let got = 0;
      receiver.on("error", (error) => {
        got = receiverCloseCode(error);
      });
      receiver.write(Buffer.from(bytes));
      await until(() => got !== 0, 1000);
      return got;
    };
    // A masked frame from the server, a text frame that is not UTF-8, a message over `maxPayload`.
    expect(await code([0x81, 0x81, 1, 2, 3, 4, 0x61])).toBe(1002);
    expect(await code([0x81, 0x01, 0xff])).toBe(1007);
    const small = new Receiver({ isServer: false, maxPayload: 2 });
    let big = 0;
    small.on("error", (error) => {
      big = receiverCloseCode(error);
    });
    small.write(Buffer.from([0x82, 0x03, 1, 2, 3]));
    await until(() => big !== 0, 1000);
    expect(big).toBe(1009);
    expect(receiverCloseCode(new Error("plain"))).toBe(1002);
  });
});

describe("request head", () => {
  test("goes out exactly as given: names, case, order, values, nothing added", async () => {
    const up = await upstream((socket) => socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"));
    const ex = await exchange(up.port, {
      target: "/caf\u00e9/a?q=%20b&x=\u00e9",
      headers: [
        ["X-One", "1"],
        ["accept", "*/*"],
        ["x-dup", "a"],
        ["Cookie", "a=1"],
        ["x-dup", "b"],
        ["X-Latin", "caf\u00e9\tx"],
      ],
    });
    const answer = response(await ex.answer);
    expect(await readAll(bodyOf(answer, () => ex.abort()))).toBe("ok");
    expect(text(up.conns[0])).toBe(
      "GET /caf\xc3\xa9/a?q=%20b&x=\xc3\xa9 HTTP/1.1\r\nX-One: 1\r\naccept: */*\r\nx-dup: a\r\nx-dup: b\r\nCookie: a=1\r\n" +
        "X-Latin: caf\xe9\tx\r\n\r\n",
    );
    expect(await until(() => up.conns[0]?.closed === true, 1000)).toBe(true);
  });

  test("names that differ only in case go out under the first spelling, values in order", async () => {
    const up = await upstream((socket) => socket.write("HTTP/1.1 204 No Content\r\n\r\n"));
    const ex = await exchange(up.port, { headers: [["X-A", "1"], ["x-b", "2"], ["x-a", "3"]] });
    response(await ex.answer).resume();
    expect(text(up.conns[0])).toBe("GET / HTTP/1.1\r\nX-A: 1\r\nX-A: 3\r\nx-b: 2\r\n\r\n");
  });

  test("framing comes from setLength only", async () => {
    const cases: { method: string; headers: [string, string][]; body: () => OutBody; wire: string }[] = [
      {
        method: "POST",
        headers: [["x-a", "1"]],
        body: () => ({ kind: "bytes", bytes: Buffer.from("hello") }),
        wire: "POST / HTTP/1.1\r\nx-a: 1\r\ncontent-length: 5\r\n\r\nhello",
      },
      {
        method: "POST",
        headers: [["x-a", "1"]],
        body: () => streamOf(["abc", "de", "z".repeat(26)]),
        wire: "POST / HTTP/1.1\r\nx-a: 1\r\ntransfer-encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n1a\r\n" + "z".repeat(26) + "\r\n0\r\n\r\n",
      },
      {
        method: "GET",
        headers: [["x-a", "1"]],
        body: () => streamOf(["abc"]),
        wire: "GET / HTTP/1.1\r\nx-a: 1\r\n\r\n",
      },
      {
        method: "PUT",
        headers: [["content-length", "5"]],
        body: () => streamOf(["he", "llo"]),
        wire: "PUT / HTTP/1.1\r\ncontent-length: 5\r\n\r\nhello",
      },
      { method: "POST", headers: [], body: () => ({ kind: "none" }), wire: "POST / HTTP/1.1\r\n\r\n" },
      {
        method: "POST",
        headers: [],
        body: () => ({ kind: "bytes", bytes: new Uint8Array() }),
        wire: "POST / HTTP/1.1\r\n\r\n",
      },
      { method: "DELETE", headers: [], body: () => ({ kind: "none" }), wire: "DELETE / HTTP/1.1\r\n\r\n" },
    ];
    for (const item of cases) {
      const up = await upstream(async (socket, conn) => {
        await until(() => text(conn) === item.wire || text(conn).length > item.wire.length, 1000);
        socket.write("HTTP/1.1 204 No Content\r\n\r\n");
      });
      const headers = [...item.headers];
      const body = setLength(item.method, headers, item.body());
      const ex = await exchange(up.port, { method: item.method, headers, body });
      response(await ex.answer).resume();
      await until(() => up.conns[0]?.closed === true, 1000);
      expect(text(up.conns[0])).toBe(item.wire);
    }
  });

  test("Expect: 100-continue is no error and adds nothing to the head", async () => {
    const up = await upstream(async (socket, conn) => {
      await until(() => text(conn).endsWith("hello"), 1000);
      socket.write("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    });
    const headers: [string, string][] = [["expect", "100-continue"]];
    const body = setLength("POST", headers, { kind: "bytes", bytes: Buffer.from("hello") });
    const ex = await exchange(up.port, { method: "POST", headers, body });
    const answer = response(await ex.answer);
    expect(answer.statusCode).toBe(200);
    expect(await readAll(bodyOf(answer, () => ex.abort()))).toBe("ok");
    expect(text(up.conns[0])).toBe("POST / HTTP/1.1\r\nexpect: 100-continue\r\ncontent-length: 5\r\n\r\nhello");
  });

  test("a header node:http refuses is a request error, and the socket closes", async () => {
    const up = await upstream(() => undefined);
    const socket = await dial(["127.0.0.1"], up.port, CONNECT_MS);
    const make = () =>
      new Exchange({
        socket,
        method: "GET",
        target: "/",
        headers: [["x-a", "1\r\nx-injected: 1"]],
        body: { kind: "none" },
        responseMs: ANSWER_MS,
      });
    let error: unknown;
    try {
      make();
    } catch (caught) {
      error = caught;
    }
    expect(kindOf(error)).toBe("request");
    expect(socket.destroyed).toBe(true);
  });
});

function streamOf(parts: string[]): OutBody {
  return {
    kind: "stream",
    stream: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(Buffer.from(part));
        controller.close();
      },
    }),
  };
}

/// What `setLength` makes of a request: the headers and the kind of body that goes out.
function framed(method: string, headers: [string, string][], body: OutBody) {
  const out = [...headers];
  const sent = setLength(method, out, body);
  return { headers: out, sent: sent.kind };
}

const stream = (): OutBody => streamOf(["abc"]);

/// An answer with a head of about `kib` KiB.
const bigHead = (kib: number) => `HTTP/1.1 200 OK\r\nx-big: ${"a".repeat(kib * 1024)}\r\nContent-Length: 2\r\n\r\nok`;

describe("setLength", () => {
  const bytes: OutBody = { kind: "bytes", bytes: Buffer.from("abc") };

  test("bytes get their content-length, in place of an invalid one", () => {
    expect(framed("POST", [["x", "1"]], bytes)).toEqual({ headers: [["x", "1"], ["content-length", "3"]], sent: "bytes" });
    expect(framed("POST", [["content-length", "abc"], ["x", "1"]], bytes)).toEqual({
      headers: [["content-length", "3"], ["x", "1"]],
      sent: "bytes",
    });
    expect(framed("POST", [["content-length", "2"], ["x", "1"], ["content-length", "3"]], bytes)).toEqual({
      headers: [["content-length", "3"], ["x", "1"]],
      sent: "bytes",
    });
  });

  test("a valid content-length is kept, comma-separated equal values too", () => {
    for (const value of ["3", " 3 ", "3, 3"]) {
      expect(framed("POST", [["Content-Length", value]], stream())).toEqual({ headers: [["Content-Length", value]], sent: "stream" });
    }
    expect(framed("PUT", [["content-length", "3"], ["content-length", "3"]], bytes).headers).toEqual([
      ["content-length", "3"],
      ["content-length", "3"],
    ]);
  });

  test("a stream without a length goes chunked, except on GET, HEAD and CONNECT", () => {
    expect(framed("POST", [["x", "1"]], stream())).toEqual({ headers: [["x", "1"], ["transfer-encoding", "chunked"]], sent: "stream" });
    expect(framed("PATCH", [["content-length", "-1"]], stream())).toEqual({
      headers: [["transfer-encoding", "chunked"]],
      sent: "stream",
    });
    for (const method of ["GET", "HEAD", "CONNECT"]) {
      expect(framed(method, [["x", "1"]], stream())).toEqual({ headers: [["x", "1"]], sent: "none" });
    }
    expect(framed("GET", [["x", "1"]], bytes)).toEqual({ headers: [["x", "1"], ["content-length", "3"]], sent: "bytes" });
  });

  test("an empty body goes without one, and without framing", () => {
    expect(framed("POST", [], { kind: "none" })).toEqual({ headers: [], sent: "none" });
    expect(framed("POST", [], { kind: "bytes", bytes: new Uint8Array() })).toEqual({ headers: [], sent: "none" });
    expect(framed("POST", [["content-length", "0"]], { kind: "none" })).toEqual({ headers: [["content-length", "0"]], sent: "none" });
  });
});

describe("answers", () => {
  test("the answer head limit is 480 KiB", async () => {
    expect(MAX_HEADER_SIZE).toBe(480 * 1024);
    const small = await upstream((socket) => socket.write(bigHead(470)));
    const ok = await exchange(small.port);
    expect(response(await ok.answer).statusCode).toBe(200);
    ok.abort();
    const large = await upstream((socket) => socket.write(bigHead(500)));
    const refused = await exchange(large.port);
    expect(kindOf(await failure(() => refused.answer))).toBe("http");
  });

  test("a body that breaks off errors the stream and drops the connection", async () => {
    const up = await upstream((socket) => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhello"));
    const ex = await exchange(up.port);
    const reader = bodyOf(response(await ex.answer), () => ex.abort()).getReader();
    const chunks: string[] = [];
    let broke = false;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        chunks.push(Buffer.from(next.value).toString());
      }
    } catch {
      broke = true;
    }
    expect(chunks.join("")).toBe("hello");
    expect(broke).toBe(true);
  });

  test("good body bytes and a malformed chunk in one packet: the head, the good bytes, then the cut", async () => {
    const up = await upstream((socket) => socket.write("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\nzz\r\n"));
    const ex = await exchange(up.port);
    const answer = response(await ex.answer);
    expect(answer.statusCode).toBe(200);
    // The caller reads later, as a proxy does once it built its response.
    await sleep(50);
    const reader = bodyOf(answer, () => ex.abort()).getReader();
    const chunks: string[] = [];
    let broke = false;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        chunks.push(Buffer.from(next.value).toString());
      }
    } catch {
      broke = true;
    }
    expect([chunks.join(""), broke]).toEqual(["hello", true]);
    expect(await until(() => up.conns[0]?.closed === true, 1000)).toBe(true);
  });

  test("relayed through Bun.serve, the good bytes before a malformed chunk reach the client before the cut", async () => {
    const up = await upstream((socket) => socket.write("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\nzz\r\n"));
    const relay = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch() {
        const ex = await exchange(up.port);
        const answer = response(await ex.answer);
        return new Response(bodyOf(answer, () => ex.abort()), { headers: { "transfer-encoding": "chunked" } });
      },
    });
    try {
      const wire = await new Promise<string>((resolve) => {
        let got = "";
        const socket = net.connect(Number(relay.port), "127.0.0.1", () => socket.write("GET / HTTP/1.1\r\nhost: x\r\n\r\n"));
        socket.on("data", (data) => (got += data.toString()));
        socket.on("close", () => resolve(got));
        setTimeout(() => {
          socket.destroy();
          resolve(got);
        }, 2000);
      });
      expect(wire.split("\r\n\r\n").slice(1).join("")).toStartWith("5\r\nhello\r\n");
    } finally {
      relay.stop(true);
    }
  });

  test("bytes after a sized body: the body read is delivered, the extra bytes dropped", async () => {
    const up = await upstream((socket) => socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nokEXTRA"));
    const ex = await exchange(up.port);
    const answer = response(await ex.answer);
    await sleep(50);
    expect([answer.statusCode, await readAll(bodyOf(answer, () => ex.abort()))]).toEqual([200, "ok"]);
    expect(await until(() => up.conns[0]?.closed === true, 1000)).toBe(true);
  });

  test("an early 413 while the upload still runs comes back with its body", async () => {
    for (const kind of ["bytes", "stream"] as const) {
      const up = await upstream((socket) => socket.end("HTTP/1.1 413 Payload Too Large\r\nContent-Length: 8\r\n\r\ntoo big!"), false);
      const size = 4 * MIB;
      const headers: [string, string][] = [["content-length", String(size)]];
      const given: OutBody =
        kind === "bytes" ? { kind: "bytes", bytes: new Uint8Array(size).fill(0x79) } : streamOf(Array.from({ length: 64 }, () => "y".repeat(size / 64)));
      const body = setLength("POST", headers, given);
      const ex = await exchange(up.port, { method: "POST", target: "/up", headers, body });
      const answer = response(await ex.answer);
      expect([kind, answer.statusCode, await readAll(bodyOf(answer, () => ex.abort()))]).toEqual([kind, 413, "too big!"]);
      expect(await until(() => up.conns[0]?.closed === true, 1000)).toBe(true);
    }
  });

  test("a caller that goes away ends the exchange: gone, and the service's connection closes", async () => {
    const up = await upstream(() => undefined);
    const controller = new AbortController();
    const ex = await exchange(up.port, { signal: controller.signal });
    await until(() => up.conns.length === 1);
    controller.abort();
    expect(kindOf(await failure(() => ex.answer))).toBe("gone");
    expect(await until(() => up.conns[0]?.closed === true, 1000)).toBe(true);
  });

  test("a refused connection is tried once more after the wait, then a connect error", async () => {
    const port = await closedPort();
    const connect = spyOn(net, "connect");
    cleanups.push(() => connect.mockRestore());
    const started = performance.now();
    const error = await failure(() => dial(["127.0.0.1"], port, CONNECT_MS, undefined, 200));
    expect(kindOf(error)).toBe("connect");
    expect(connect).toHaveBeenCalledTimes(2);
    expect(performance.now() - started).toBeGreaterThanOrEqual(200);
    expect(RETRY_WAIT_MS).toBe(500);
  });

  test("a service that takes connections again after the wait gets the connection", async () => {
    const closed = await closedPort();
    const up = await upstream((socket) => socket.write("HTTP/1.1 204 No Content\r\n\r\n"));
    // The first try reaches the closed port; the second the port that listens, as a new pod behind the same address.
    const real = net.connect.bind(net) as (options: net.NetConnectOpts) => net.Socket;
    let tries = 0;
    const connect = spyOn(net, "connect").mockImplementation(((options: net.TcpNetConnectOpts) => {
      tries += 1;
      return real({ ...options, port: tries === 1 ? closed : up.port });
    }) as unknown as typeof net.connect);
    cleanups.push(() => connect.mockRestore());
    const socket = await dial(["127.0.0.1"], closed, CONNECT_MS, undefined, 50);
    expect(tries).toBe(2);
    expect(socket.remotePort).toBe(up.port);
    socket.destroy();
  });

  test("the wait ends the dial when the caller goes away or the connect time runs out", async () => {
    const port = await closedPort();
    const gone = new AbortController();
    const dialing = failure(() => dial(["127.0.0.1"], port, CONNECT_MS, gone.signal, 60_000));
    setTimeout(() => gone.abort(), 50);
    expect(kindOf(await dialing)).toBe("gone");
    expect(kindOf(await failure(() => dial(["127.0.0.1"], port, 100, undefined, 60_000)))).toBe("timeout");
  });

  test("dial tries each address in turn", async () => {
    const up = await upstream((socket) => socket.write("HTTP/1.1 204 No Content\r\n\r\n"));
    // Only 127.0.0.1 listens; 127.0.0.2 (loopback too) refuses.
    const socket = await dial(["127.0.0.2", "127.0.0.1"], up.port, CONNECT_MS);
    expect(socket.remoteAddress).toBe("127.0.0.1");
    socket.destroy();
    expect(kindOf(await failure(() => dial([], up.port, CONNECT_MS)))).toBe("connect");
    const aborted = AbortSignal.abort();
    expect(kindOf(await failure(() => dial(["127.0.0.1"], up.port, CONNECT_MS, aborted)))).toBe("gone");
  });
});

/// A connection that broke before the answer, with or without request bytes written.
function broken(unsent: boolean): ExchangeError {
  return new ExchangeError("http", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }), unsent);
}

describe("sending again after a broken connection", () => {
  const bytes: OutBody = { kind: "bytes", bytes: new Uint8Array([1]) };
  const none: OutBody = { kind: "none" };
  const streamed: OutBody = { kind: "stream", stream: new ReadableStream() };

  test("a request nothing of which was written goes again, whatever its method", () => {
    for (const method of ["GET", "POST", "PATCH", "PUT"]) {
      expect(sendAgain(broken(true), method, none)).toBe(true);
      expect(sendAgain(broken(true), method, bytes)).toBe(true);
    }
  });

  test("a written request goes again only when its method is idempotent", () => {
    for (const method of ["GET", "HEAD", "OPTIONS", "TRACE", "PUT", "DELETE", "get"]) expect(sendAgain(broken(false), method, bytes)).toBe(true);
    for (const method of ["POST", "PATCH", "CONNECT", "PROPFIND"]) expect(sendAgain(broken(false), method, bytes)).toBe(false);
  });

  test("a streamed body never goes again, and only a broken connection counts", () => {
    expect(sendAgain(broken(true), "GET", streamed)).toBe(false);
    expect(sendAgain(new ExchangeError("timeout", "no answer in time"), "GET", none)).toBe(false);
    expect(sendAgain(new ExchangeError("connect", "refused"), "GET", none)).toBe(false);
    expect(sendAgain(new Error("other"), "GET", none)).toBe(false);
    // An answer that cannot be read came from the service: it got the request.
    const unreadable = new ExchangeError("http", Object.assign(new Error("Parse Error"), { code: "HPE_INVALID_CONSTANT" }));
    expect(sendAgain(unreadable, "GET", none)).toBe(false);
  });

  test("an exchange on a connection the service already closed fails as unsent", async () => {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => server.close());
    const socket = await dial(["127.0.0.1"], (server.address() as net.AddressInfo).port, CONNECT_MS);
    await new Promise<void>((resolve) => {
      if (socket.destroyed || socket.readableEnded) resolve();
      else socket.once("close", () => resolve()).once("end", () => resolve());
    });
    socket.destroy();
    const closed = new Exchange({ socket, method: "POST", target: "/", headers: [], body: none, responseMs: ANSWER_MS });
    const error = await failure(() => closed.answer);
    expect(kindOf(error)).toBe("http");
    expect((error as ExchangeError).unsent).toBe(true);
  });

  test("an exchange whose request the service read and then dropped fails as sent", async () => {
    const up = await upstream((socket) => socket.destroy());
    const dropped = await exchange(up.port, { method: "POST", body: bytes, headers: [["content-length", "1"]] });
    const error = await failure(() => dropped.answer);
    expect(kindOf(error)).toBe("http");
    expect((error as ExchangeError).unsent).toBe(false);
    expect(sendAgain(error, "PUT", bytes)).toBe(true);
    expect(sendAgain(error, "POST", bytes)).toBe(false);
  });
});
