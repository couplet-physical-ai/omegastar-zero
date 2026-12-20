import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import tls from "node:tls";
import { gzipSync } from "node:zlib";

import { isConnectOrTimeout, OmzError } from "./error.ts";
import {
  BadScheme,
  captureLeafCertificate,
  CertificateRefused,
  ConnectTimeout,
  HttpClient,
  type HttpClientOptions,
  type HttpInit,
  PinMismatch,
  ProxyTunnelError,
  RedirectError,
  wasResent,
} from "./http.ts";
import { MultipartForm, MultipartPart } from "./http-multipart.ts";
import { KeptObjects } from "./testing.ts";
import { USER_AGENT } from "./version.ts";

// testdata/tls contains a root and its leaf for localhost and 127.0.0.1.
// testdata/http contains a CA leaf, an expired leaf, and a wrong-host leaf under another root.
const pem = (dir: string, name: string): string => readFileSync(join(import.meta.dir, "testdata", dir, `${name}.pem`), "utf8");
const ROOT = pem("tls", "root");
const GOOD = pem("tls", "good");
const CA_LEAF = pem("tls", "caleaf");
const OTHER_ROOT = pem("http", "root");
const EXPIRED = pem("http", "expired");
const WRONG_HOST = pem("http", "wronghost");

function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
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

function listening(server: net.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
}

/// A raw server passes each request head and body as latin1, using content-length framing.
/// It also passes the socket and records each request's connection number.
async function rawServer(answer: (request: string, socket: net.Socket) => void) {
  const requests: [number, string][] = [];
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    const connection = connections;
    socket.on("error", () => undefined);
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      for (;;) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const length = Number(/\ncontent-length: *(\d+)/i.exec(buffer.slice(0, end))?.[1] ?? 0);
        if (buffer.length < end + 4 + length) return;
        const request = buffer.slice(0, end + 4 + length);
        buffer = buffer.slice(end + 4 + length);
        requests.push([connection, request]);
        answer(request, socket);
      }
    });
  });
  const port = await listening(server);
  return { requests, port, connections: () => connections, close: () => server.close() };
}

/// A TLS server presenting `cert` (certificate then key) that counts the bytes it receives and the connections
/// that finished their handshake.
async function tlsServer(cert: string) {
  let bytes = 0;
  let handshakes = 0;
  const server = tls.createServer({ cert, key: cert }, (socket) => {
    handshakes += 1;
    socket.on("error", () => undefined);
    socket.on("data", (data: Buffer) => {
      bytes += data.length;
      socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
    });
  });
  server.on("tlsClientError", () => undefined);
  const port = await listening(server);
  return { port, bytes: () => bytes, handshakes: () => handshakes, close: () => server.close() };
}

function stream(...parts: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });
}

function pinOf(cert: string): string {
  return createHash("sha256").update(new X509Certificate(cert).raw).digest("hex");
}

/// The value of the `proxy-authorization` line of a request head split into lines.
function proxyAuth(head: string[] | undefined): string | undefined {
  return head?.find((line) => line.toLowerCase().startsWith("proxy-authorization:"))?.slice(21);
}

/// The `code` of an error or of the first error down its `cause` chain that has one.
function codeOf(error: unknown): unknown {
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

describe("failures", () => {
  test("a refused connection is a connect error (503), never a database error", async () => {
    const port = await closedPort();
    const error = await failure(() => new HttpClient().fetch(`http://127.0.0.1:${port}/`));
    expect(isConnectOrTimeout(error)).toBe(true);
    expect(OmzError.upstream("keycloak", error).body().error.code).toBe("service_starting");
    expect(OmzError.from(error).body().error.code).toBe("internal_error");
  });

  test("a reset after the connection was made is no connect error (502 upstream_error), as in reqwest", async () => {
    const server = await rawServer((_, socket) => socket.resetAndDestroy());
    try {
      const error = await failure(() => new HttpClient().fetch(`http://127.0.0.1:${server.port}/`));
      expect(error).toBeInstanceOf(Error);
      expect(isConnectOrTimeout(error)).toBe(false);
      expect(OmzError.upstream("keycloak", error).body().error.code).toBe("upstream_error");
      expect(OmzError.from(error).body().error.code).toBe("internal_error");
    } finally {
      server.close();
    }
  });

  test("a silent address times out on connect, not after the whole request", async () => {
    const client = new HttpClient(undefined, 200);
    const started = Date.now();
    // 192.0.2.0/24 is TEST-NET-1: nothing answers.
    const error = await failure(() => client.fetch("http://192.0.2.1:9/", { timeoutMs: 5000 }));
    expect(Date.now() - started).toBeLessThan(3000);
    expect(error).toBeInstanceOf(ConnectTimeout);
    expect(isConnectOrTimeout(error)).toBe(true);
    expect(OmzError.upstream("x", error).body().error.code).toBe("service_starting");
  });

  test("the total timeout covers a slow answer and its body, and rejects with the signal's reason", async () => {
    const server = await rawServer((request, socket) => {
      if (request.startsWith("GET /slow-body ")) socket.write("HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\nabc");
    });
    const client = new HttpClient({});
    try {
      const late = await failure(() => client.fetch(`http://127.0.0.1:${server.port}/late`, { timeoutMs: 200 }));
      expect((late as Error).name).toBe("TimeoutError");
      expect(isConnectOrTimeout(late)).toBe(true);
      const slow = await client.fetch(`http://127.0.0.1:${server.port}/slow-body`, { timeoutMs: 300 });
      const reader = slow.body?.getReader();
      expect(new TextDecoder().decode((await reader?.read())?.value)).toBe("abc");
      const error = await failure(async () => reader?.read());
      expect((error as Error).name).toBe("TimeoutError");
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);
      const aborted = await failure(() => client.fetch(`http://127.0.0.1:${server.port}/late`, { signal: controller.signal }));
      expect((aborted as Error).name).toBe("AbortError");
    } finally {
      client.close();
      server.close();
    }
  });

  test("a body cut short fails", async () => {
    const server = await rawServer((_, socket) => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\nabc"));
    const client = new HttpClient({});
    try {
      const short = await client.fetch(`http://127.0.0.1:${server.port}/short`);
      expect(await failure(() => short.text())).toBeInstanceOf(Error);
    } finally {
      client.close();
      server.close();
    }
  });

  test("an abort or a timeout while the TLS handshake runs closes the connection at once", async () => {
    let closed = 0;
    let accepted = 0;
    const silent = net.createServer((socket) => {
      accepted += 1;
      socket.on("error", () => undefined);
      socket.on("close", () => (closed += 1));
      socket.resume();
    });
    const port = await listening(silent);
    try {
      for (const client of [new HttpClient({ ca: ROOT }), new HttpClient({ pinned: "00".repeat(32) })]) {
        const before = closed;
        const error = await failure(() => client.fetch(`https://127.0.0.1:${port}/`, { timeoutMs: 200 }));
        expect((error as Error).name).toBe("TimeoutError");
        await Bun.sleep(100);
        expect(closed).toBe(before + 1);
      }
      const capture = await failure(() => captureLeafCertificate(`https://127.0.0.1:${port}/`, { timeoutMs: 200 }));
      expect((capture as Error).name).toBe("TimeoutError");
      const connect = await failure(() => captureLeafCertificate(`https://127.0.0.1:${port}/`, { connectTimeoutMs: 200 }));
      expect(connect).toBeInstanceOf(ConnectTimeout);
      await Bun.sleep(100);
      expect([accepted, closed]).toEqual([4, 4]);
    } finally {
      silent.close();
    }
  });
});

describe("requests and answers", () => {
  test("the core client says its user agent and accepts anything; a bare client says no user agent", async () => {
    const server = await rawServer((_, socket) => socket.write("HTTP/1.1 204 No Content\r\n\r\n"));
    const core = new HttpClient();
    const bare = new HttpClient({});
    const custom = new HttpClient({ userAgent: "probe/1", defaultHeaders: { "X-Token": "t", accept: "text/plain" } });
    const forward = new HttpClient({ userAgent: null, defaultAccept: false });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      expect((await core.fetch(`${base}/a`)).status).toBe(204);
      expect((await bare.fetch(`${base}/b`)).status).toBe(204);
      expect((await custom.fetch(`${base}/c`, { headers: { "x-token": "mine" } })).status).toBe(204);
      expect((await forward.fetch(`${base}/d`)).status).toBe(204);
      const seen = server.requests.map(([, request]) => {
        const lines = request.toLowerCase().split("\r\n");
        const header = (name: string) => lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
        return [header("accept"), header("user-agent"), header("x-token"), header("accept-encoding")];
      });
      expect(seen).toEqual([
        ["*/*", USER_AGENT.toLowerCase(), undefined, undefined],
        ["*/*", undefined, undefined, undefined],
        ["text/plain", "probe/1", "mine", undefined],
        [undefined, undefined, undefined, undefined],
      ]);
    } finally {
      for (const client of [core, bare, custom, forward]) client.close();
      server.close();
    }
  });

  test("request bodies: the bytes as given, and the content type each kind of body sets", async () => {
    const seen: [string | null, string, string | null][] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const type = request.headers.get("content-type");
        let body: string;
        if (type?.startsWith("multipart/form-data")) {
          const fields: [string, string][] = [];
          for (const [name, value] of await request.formData()) {
            fields.push([name, typeof value === "string" ? value : `${value.name}:${value.type}:${await value.text()}`]);
          }
          body = JSON.stringify(fields);
        } else {
          body = Buffer.from(await request.arrayBuffer()).toString("latin1");
        }
        seen.push([type, body, request.headers.get("transfer-encoding")]);
        return new Response(null, { status: 204 });
      },
    });
    const client = new HttpClient({});
    const at = `http://127.0.0.1:${server.port}/`;
    try {
      await client.fetch(at, { method: "POST", body: "héllo" });
      await client.fetch(at, { method: "POST", body: new Uint8Array([1, 2, 3]) });
      await client.fetch(at, { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' });
      await client.fetch(at, { method: "POST", body: new URLSearchParams([["token", "a b&c=d"]]) });
      await client.fetch(at, { method: "POST", body: new Blob(["xy"]) });
      await client.fetch(at, { method: "POST", body: stream("ab", "cde") });
      const data = new FormData();
      data.append("a", "1");
      data.append("f", new File(["xy"], "n.pdf", { type: "application/pdf" }));
      await client.fetch(at, { method: "POST", body: data });
      const form = new MultipartForm().text("title", "Notes").part("file", MultipartPart.bytes("%PDF").fileName("a.pdf").mimeStr("application/pdf"));
      await client.fetch(at, { method: "POST", body: form });
      expect(seen).toEqual([
        [null, "hÃ©llo", null],
        [null, "\u0001\u0002\u0003", null],
        ["application/json", '{"a":1}', null],
        ["application/x-www-form-urlencoded", "token=a+b%26c%3Dd", null],
        [null, "xy", null],
        [null, "abcde", "chunked"],
        [expect.stringMatching(/^multipart\/form-data; ?boundary=/) as unknown as string, '[["a","1"],["f","n.pdf:application/pdf:xy"]]', null],
        [expect.stringMatching(/^multipart\/form-data; ?boundary=/) as unknown as string, '[["title","Notes"],["file","a.pdf:application/pdf:%PDF"]]', null],
      ]);
    } finally {
      client.close();
      server.stop(true);
    }
  });

  test("methods go as written, an empty query keeps its '?', CONNECT asks for host:port, a GET drops a stream without length and sizes bytes", async () => {
    const server = await rawServer((_, socket) => socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"));
    const base = `http://127.0.0.1:${server.port}`;
    try {
      for (const method of ["get", "patch", "propfind", "PATCH"]) {
        const client = new HttpClient({});
        expect((await client.fetch(`${base}/m`, { method })).status).toBe(200);
        client.close();
      }
      const client = new HttpClient({});
      expect((await client.fetch(`${base}/q?`)).status).toBe(200);
      const empty = new ReadableStream({ start: (controller) => controller.close() });
      expect((await client.fetch(`${base}/stream`, { body: empty })).status).toBe(200);
      expect((await client.fetch(`${base}/`, { method: "CONNECT" })).status).toBe(200);
      expect((await client.fetch(`${base}/sized`, { body: "abc" })).status).toBe(200);
      client.close();
      expect(server.requests.map(([, request]) => request.split("\r\n")[0])).toEqual([
        "get /m HTTP/1.1",
        "patch /m HTTP/1.1",
        "propfind /m HTTP/1.1",
        "PATCH /m HTTP/1.1",
        "GET /q? HTTP/1.1",
        "GET /stream HTTP/1.1",
        `CONNECT 127.0.0.1:${server.port} HTTP/1.1`,
        "GET /sized HTTP/1.1",
      ]);
      const sized = server.requests[7]?.[1] ?? "";
      expect([/\ncontent-length: 3\r\n/i.test(sized), sized.endsWith("\r\n\r\nabc")]).toEqual([true, true]);
      const get = server.requests[5]?.[1].toLowerCase() ?? "";
      expect([get.includes("transfer-encoding"), get.includes("content-length")]).toEqual([false, false]);
    } finally {
      server.close();
    }
  });

  test("a status outside 200 to 599 and repeated headers pass through", async () => {
    const server = await rawServer((_, socket) =>
      socket.write("HTTP/1.1 999 High\r\nx-r: 1\r\nx-r: 2\r\nset-cookie: a=1\r\nset-cookie: b=2\r\ncontent-length: 2\r\n\r\nok"),
    );
    const client = new HttpClient({});
    try {
      const response = await client.fetch(`http://127.0.0.1:${server.port}/`);
      expect(response.status).toBe(999);
      expect(response.headers.get("x-r")).toBe("1, 2");
      expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
      expect(await response.text()).toBe("ok");
    } finally {
      client.close();
      server.close();
    }
  });
});

describe("redirects", () => {
  test("ten at most; 301 and 302 turn a POST into a GET, 303 anything but HEAD; 307 keeps method and body", async () => {
    const seen: [string, string, string, string | null][] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        seen.push([request.method, url.pathname, await request.text(), request.headers.get("content-type")]);
        const n = Number(url.searchParams.get("n") ?? "0");
        const limit = Number(url.searchParams.get("limit") ?? "0");
        if (url.pathname === "/hop" && n < limit) return new Response(null, { status: 302, headers: { location: `/hop?n=${n + 1}&limit=${limit}` } });
        const status = Number(url.pathname.slice(1));
        if ([301, 302, 303, 307, 308].includes(status)) return new Response(null, { status, headers: { location: "/done" } });
        return new Response(`done ${n}`);
      },
    });
    const client = new HttpClient();
    const base = `http://127.0.0.1:${server.port}`;
    const json = { "content-type": "text/plain" };
    try {
      const ok = await client.fetch(`${base}/hop?n=0&limit=10`, { method: "POST", body: "x", headers: json });
      expect([await ok.text(), ok.redirected, ok.url]).toEqual(["done 10", true, `${base}/hop?n=10&limit=10`]);
      expect(seen.slice(0, 2)).toEqual([
        ["POST", "/hop", "x", "text/plain"],
        ["GET", "/hop", "", null],
      ]);
      seen.length = 0;
      const error = await failure(() => client.fetch(`${base}/hop?n=0&limit=11`));
      expect(error).toBeInstanceOf(RedirectError);
      expect(seen.length).toBe(11);
      expect(isConnectOrTimeout(error)).toBe(false);
      for (const [status, method, want] of [
        [301, "POST", "GET"],
        [302, "PUT", "PUT"],
        [303, "PUT", "GET"],
        [303, "HEAD", "HEAD"],
        [307, "POST", "POST"],
        [308, "PUT", "PUT"],
      ] as [number, string, string][]) {
        seen.length = 0;
        const response = await client.fetch(`${base}/${status}`, { method, body: method === "HEAD" ? undefined : "b", headers: json });
        expect(response.status).toBe(200);
        const kept = want === method && status !== 303;
        expect(seen[1]).toEqual([want, "/done", kept && method !== "HEAD" ? "b" : "", kept && method !== "HEAD" ? "text/plain" : null]);
      }
      // A stream cannot be sent twice: a 307 answers as is.
      const empty = new ReadableStream({ start: (controller) => controller.close() });
      expect((await client.fetch(`${base}/307`, { method: "POST", body: empty })).status).toBe(307);
    } finally {
      client.close();
      server.stop(true);
    }
  });

  test("leaving the origin drops credentials and cookies; a referer names the previous URL", async () => {
    const seen: Record<string, string | null>[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        const h = (name: string) => request.headers.get(name);
        seen.push({ host: url.host, authorization: h("authorization"), cookie: h("cookie"), x: h("x-a"), referer: h("referer") });
        if (url.pathname === "/cross") return new Response(null, { status: 302, headers: { location: `http://localhost:${url.port}/target#f` } });
        if (url.pathname === "/same") return new Response(null, { status: 302, headers: { location: "/target" } });
        return new Response("ok");
      },
    });
    const client = new HttpClient({});
    const headers = { authorization: "x", cookie: "c=1", "x-a": "1" };
    try {
      await client.fetch(`http://127.0.0.1:${server.port}/same`, { headers });
      await client.fetch(`http://u:p@127.0.0.1:${server.port}/cross#frag`, { headers: { cookie: "c=1", "x-a": "1" } });
      const at = `127.0.0.1:${server.port}`;
      expect(seen).toEqual([
        { host: at, authorization: "x", cookie: "c=1", x: "1", referer: null },
        { host: at, authorization: "x", cookie: "c=1", x: "1", referer: `http://${at}/same` },
        { host: at, authorization: `Basic ${btoa("u:p")}`, cookie: "c=1", x: "1", referer: null },
        { host: `localhost:${server.port}`, authorization: null, cookie: null, x: "1", referer: `http://${at}/cross` },
      ]);
    } finally {
      client.close();
      server.stop(true);
    }
  });

  test("policies: none, limited, manual and error, and only http(s) targets", async () => {
    const server = await rawServer((request, socket) => {
      const path = request.split(" ")[1] ?? "";
      if (path === "/ftp") socket.write("HTTP/1.1 302 Found\r\nlocation: ftp://x/\r\ncontent-length: 0\r\n\r\n");
      else if (path.startsWith("/hop")) socket.write(`HTTP/1.1 302 Found\r\nlocation: /hop${Number(path.slice(4)) + 1}\r\ncontent-length: 0\r\n\r\n`);
      else socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    });
    const at = (path: string): string => `http://127.0.0.1:${server.port}${path}`;
    const none = new HttpClient({ redirect: "none" });
    const two = new HttpClient({ redirect: 2, referer: false });
    try {
      expect((await none.fetch(at("/hop0"))).status).toBe(302);
      server.requests.length = 0;
      const error = await failure(() => two.fetch(at("/hop0")));
      expect(error).toBeInstanceOf(RedirectError);
      expect(server.requests.map(([, request]) => request.split("\r\n")[0])).toEqual(["GET /hop0 HTTP/1.1", "GET /hop1 HTTP/1.1", "GET /hop2 HTTP/1.1"]);
      expect(server.requests.some(([, request]) => request.toLowerCase().includes("referer"))).toBe(false);
      expect(await failure(() => two.fetch(at("/ftp")))).toBeInstanceOf(BadScheme);
      expect(await failure(() => two.fetch("ftp://x/"))).toBeInstanceOf(BadScheme);
      expect((await two.fetch(at("/hop0"), { redirect: "manual" })).status).toBe(302);
      expect(await failure(() => two.fetch(at("/hop0"), { redirect: "error" }))).toBeInstanceOf(TypeError);
    } finally {
      none.close();
      two.close();
      server.close();
    }
  });
});

describe("bodies and connections", () => {
  test("bodies arrive as sent: a gzip body byte-exact with its content-encoding, every header kept", async () => {
    const packed = gzipSync(Buffer.from("x".repeat(10_000)));
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) =>
        new URL(request.url).pathname === "/go"
          ? new Response(null, { status: 301, headers: { location: "/release.tar.gz" } })
          : new Response(packed, { headers: { "content-encoding": "gzip", "content-type": "application/gzip" } }),
    });
    const client = new HttpClient();
    try {
      const response = await client.fetch(`http://127.0.0.1:${server.port}/go`);
      expect(response.headers.get("content-encoding")).toBe("gzip");
      const body = Buffer.from(await response.arrayBuffer());
      expect(createHash("sha256").update(body).digest("hex")).toBe(createHash("sha256").update(packed).digest("hex"));
      expect(response.url).toBe(`http://127.0.0.1:${server.port}/release.tar.gz`);
    } finally {
      client.close();
      server.stop(true);
    }
  });

  test("a response head as large as hyper reads is read", async () => {
    const big = "x".repeat(300_000);
    const server = await rawServer((_, socket) => socket.write(`HTTP/1.1 200 OK\r\nx-big: ${big}\r\ncontent-length: 0\r\n\r\n`));
    const client = new HttpClient({});
    try {
      expect((await client.fetch(`http://127.0.0.1:${server.port}/`)).headers.get("x-big")).toBe(big);
    } finally {
      client.close();
      server.close();
    }
  });

  test("requests share a kept-alive connection; without idle connections each opens its own; a lookup picks the address", async () => {
    const server = await rawServer((_, socket) => socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"));
    const pooled = new HttpClient({});
    const looked: string[] = [];
    const single = new HttpClient({
      poolMaxIdlePerHost: 0,
      lookup: (hostname, options, callback) => {
        looked.push(hostname);
        const answer = callback as (error: Error | null, address: unknown, family?: number) => void;
        if (options.all === true) answer(null, [{ address: "127.0.0.1", family: 4 }]);
        else answer(null, "127.0.0.1", 4);
      },
    });
    try {
      for (let i = 0; i < 3; i += 1) expect(await (await pooled.fetch(`http://127.0.0.1:${server.port}/p`)).text()).toBe("ok");
      expect(server.connections()).toBe(1);
      for (let i = 0; i < 2; i += 1) expect(await (await single.fetch(`http://example.test:${server.port}/s`)).text()).toBe("ok");
      expect(server.connections()).toBe(3);
      expect(looked).toEqual(["example.test", "example.test"]);
      expect(server.requests.slice(3).map(([, request]) => /\nhost: (.*)\r/i.exec(request)?.[1])).toEqual([`example.test:${server.port}`, `example.test:${server.port}`]);
    } finally {
      pooled.close();
      single.close();
      server.close();
    }
  });

  test("a redirect answered on a connection the server then closes is followed on a new one", async () => {
    // As setup's: each answer closes its connection right after, so the redirected GET finds the pooled one gone.
    const server = http.createServer((request, response) => {
      if (request.url?.startsWith("/from")) response.writeHead(302, { location: "/to", "content-length": "0" });
      response.end(request.url === "/to" ? "ok" : undefined, () => setImmediate(() => request.socket.destroy()));
    });
    const port = await listening(server);
    const client = new HttpClient();
    try {
      for (let i = 0; i < 20; i += 1) expect(await (await client.fetch(`http://127.0.0.1:${port}/from${i}`)).text()).toBe("ok");
    } finally {
      client.close();
      server.close();
    }
  });

  test("a request right after the server closed the pooled connection is sent on a new one", async () => {
    // As platform's: answer, then close; the next request (GET or POST) follows at once.
    const bodies: string[] = [];
    const server = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString()));
      request.on("end", () => {
        bodies.push(`${request.method} ${body}`);
        response.end("ok", () => request.socket.destroy());
      });
    });
    const port = await listening(server);
    const client = new HttpClient();
    try {
      for (let i = 0; i < 20; i += 1) {
        const init = i % 2 === 0 ? {} : { method: "POST", body: `b${i}` };
        expect(await (await client.fetch(`http://127.0.0.1:${port}/x`, init)).text()).toBe("ok");
      }
      expect(bodies).toEqual(Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? "GET " : `POST b${i}`)));
    } finally {
      client.close();
      server.close();
    }
  });

  test("a pooled connection reset after the request went out sends GET, HEAD, OPTIONS, PUT, DELETE and TRACE once more on a new one", async () => {
    // Each connection answers its first request, then reads the next and closes without an answer.
    const answered = new WeakSet<net.Socket>();
    const server = await rawServer((request, socket) => {
      if (answered.has(socket)) {
        socket.destroy();
        return;
      }
      answered.add(socket);
      socket.write(`HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n${request.startsWith("HEAD ") ? "" : "ok"}`);
    });
    const client = new HttpClient({});
    try {
      expect(await (await client.fetch(`http://127.0.0.1:${server.port}/prime`)).text()).toBe("ok");
      const methods = ["GET", "HEAD", "OPTIONS", "PUT", "DELETE", "TRACE"];
      for (const method of methods) {
        // The pooled connection is open when the request goes out, so its bytes reach the server.
        await Bun.sleep(20);
        const response = await client.fetch(`http://127.0.0.1:${server.port}/${method}`, method === "PUT" ? { method, body: "put" } : { method });
        expect([response.status, method === "HEAD" ? "ok" : await response.text()]).toEqual([200, "ok"]);
      }
      // Each one reached the connection that dropped it, then a new connection that answered it: two copies.
      const heads = server.requests.slice(1).map(([connection, request]) => [connection, request.split("\r\n")[0]]);
      expect(heads).toEqual(methods.flatMap((method, i) => [1, 2].map((more) => [i + more, `${method} /${method} HTTP/1.1`])));
      expect(server.requests.filter(([, request]) => request.startsWith("PUT ")).map(([, request]) => request.endsWith("\r\n\r\nput"))).toEqual([true, true]);
      expect(server.connections()).toBe(methods.length + 1);
    } finally {
      client.close();
      server.close();
    }
  });

  test("a POST, a PATCH or a streamed body on a pooled connection reset after it went out is not sent again", async () => {
    const answered = new WeakSet<net.Socket>();
    const server = await rawServer((_, socket) => {
      if (answered.has(socket)) {
        socket.destroy();
        return;
      }
      answered.add(socket);
      socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
    });
    const client = new HttpClient({});
    try {
      const cases: [string, HttpInit][] = [
        ["POST", { method: "POST", body: "post" }],
        ["PATCH", { method: "PATCH", body: "patch" }],
        ["PUT", { method: "PUT", body: stream("stream") }],
      ];
      for (const [method, init] of cases) {
        expect(await (await client.fetch(`http://127.0.0.1:${server.port}/prime-${method}`)).text()).toBe("ok");
        await Bun.sleep(20);
        const error = await failure(() => client.fetch(`http://127.0.0.1:${server.port}/${method}`, init));
        expect(error).toBeInstanceOf(Error);
        expect([codeOf(error), wasResent(error), isConnectOrTimeout(error)]).toEqual(["ECONNRESET", false, false]);
        expect(server.requests.filter(([, request]) => request.startsWith(`${method} /${method} `)).length).toBe(1);
      }
      expect(server.connections()).toBe(3);
    } finally {
      client.close();
      server.close();
    }
  });

  test("a pooled connection the server closed before the request was written to it gets none of it: any request goes on a new one", async () => {
    // The server closes the idle connection with FIN, then RST, as the next request starts.
    // The client has not read the close yet, so the request waits for the event loop.
    // No request bytes reach the closed connection.
    const sockets: net.Socket[] = [];
    const server = await rawServer((_, socket) => {
      sockets.push(socket);
      socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
    });
    const client = new HttpClient({});
    try {
      const at = `http://127.0.0.1:${server.port}`;
      for (const close of [(s: net.Socket) => s.end(), (s: net.Socket) => s.resetAndDestroy()]) {
        expect(await (await client.fetch(`${at}/prime`)).text()).toBe("ok");
        await Bun.sleep(20);
        const pending = client.fetch(`${at}/post`, { method: "POST", body: "once" });
        const pooled = sockets.at(-1);
        if (pooled !== undefined) close(pooled);
        expect(await (await pending).text()).toBe("ok");
        await Bun.sleep(20);
        const streamed = client.fetch(`${at}/stream`, { method: "POST", headers: { "content-length": "6" }, body: stream("st", "ream") });
        const last = sockets.at(-1);
        if (last !== undefined) close(last);
        expect(await (await streamed).text()).toBe("ok");
        client.close();
      }
      // Each POST went out once, on the connection opened after the pooled one closed.
      expect(server.requests.map(([connection, request]) => [connection, request.split("\r\n")[0]])).toEqual([
        [1, "GET /prime HTTP/1.1"],
        [2, "POST /post HTTP/1.1"],
        [3, "POST /stream HTTP/1.1"],
        [4, "GET /prime HTTP/1.1"],
        [5, "POST /post HTTP/1.1"],
        [6, "POST /stream HTTP/1.1"],
      ]);
      expect(server.requests.filter(([connection]) => connection === 3 || connection === 6).map(([, request]) => request.endsWith("\r\n\r\nstream"))).toEqual([true, true]);
    } finally {
      client.close();
      server.close();
    }
  });
});

describe("https", () => {
  test("trust: added roots as PEM or DER, a pinned leaf, invalid certificates allowed", async () => {
    const server = await tlsServer(GOOD);
    const der = new X509Certificate(GOOD).raw;
    const pin = createHash("sha256").update(der).digest("hex");
    const clients = [
      new HttpClient({ ca: ROOT }),
      new HttpClient({ ca: [new X509Certificate(ROOT).raw] }),
      new HttpClient({ pinned: pin }),
      new HttpClient({ acceptInvalidCerts: true }),
    ];
    try {
      for (const client of clients) {
        expect(await (await client.fetch(`https://127.0.0.1:${server.port}/a`)).text()).toBe("ok");
        expect(await (await client.fetch(`https://localhost:${server.port}/b`)).text()).toBe("ok");
      }
      // Two connections per client at most: requests share kept-alive connections.
      expect(server.handshakes()).toBeLessThanOrEqual(8);
    } finally {
      for (const client of clients) client.close();
      server.close();
    }
  });

  test("NODE_EXTRA_CA_CERTS adds trusted roots", async () => {
    const server = await tlsServer(GOOD);
    const script = `const { HttpClient } = await import(${JSON.stringify(join(import.meta.dir, "http.ts"))});
      const answer = await new HttpClient({}).fetch(process.argv[1]).then((r) => r.text(), (e) => e.code);
      console.log(answer);
      process.exit(0);`;
    try {
      const outcomes: string[] = [];
      for (const extra of [{}, { NODE_EXTRA_CA_CERTS: join(import.meta.dir, "testdata", "tls", "root.pem") }]) {
        const child = Bun.spawn([process.execPath, "-e", script, `https://localhost:${server.port}/`], {
          env: { ...process.env, NODE_EXTRA_CA_CERTS: "", ...extra },
          stdout: "pipe",
          timeout: 30_000,
        });
        outcomes.push((await new Response(child.stdout).text()).trim());
      }
      expect(outcomes).toEqual(["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ok"]);
    } finally {
      server.close();
    }
  });

  test("a certificate refused is refused before any request byte, as a connect error (503)", async () => {
    const cases: [string, HttpClientOptions, string, unknown][] = [
      [GOOD, {}, "localhost", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"],
      [GOOD, { pinned: pinOf(CA_LEAF) }, "localhost", "ERR_TLS_CERT_PIN_MISMATCH"],
      [EXPIRED, { ca: OTHER_ROOT }, "localhost", "CERT_HAS_EXPIRED"],
      [WRONG_HOST, { ca: OTHER_ROOT }, "localhost", "ERR_TLS_CERT_ALTNAME_INVALID"],
      [WRONG_HOST, { ca: OTHER_ROOT }, "127.0.0.1", "ERR_TLS_CERT_ALTNAME_INVALID"],
      [CA_LEAF, { ca: ROOT }, "localhost", "ERR_TLS_CERT_CA_USED_AS_END_ENTITY"],
    ];
    for (const [cert, options, host, code] of cases) {
      const server = await tlsServer(cert);
      const client = new HttpClient(options);
      try {
        const error = await failure(() => client.fetch(`https://${host}:${server.port}/`));
        expect([host, code, codeOf(error)]).toEqual([host, code, code]);
        expect(isConnectOrTimeout(error)).toBe(true);
        expect(OmzError.upstream("x", error).body().error.code).toBe("service_starting");
        expect(OmzError.from(error).body().error.code).toBe("internal_error");
        if (code === "ERR_TLS_CERT_PIN_MISMATCH") expect(error).toBeInstanceOf(PinMismatch);
        if (code === "ERR_TLS_CERT_CA_USED_AS_END_ENTITY") expect(error).toBeInstanceOf(CertificateRefused);
        await Bun.sleep(20);
        expect(server.bytes()).toBe(0);
      } finally {
        client.close();
        server.close();
      }
    }
  });

  test("a TLS handshake that fails is a connect error (503)", async () => {
    // A plain HTTP server answers the ClientHello; another closes the connection at once.
    const plain = net.createServer((socket) => socket.once("data", () => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")).on("error", () => undefined));
    const silent = net.createServer((socket) => socket.end());
    const ports = [await listening(plain), await listening(silent)];
    try {
      for (const port of ports) {
        const error = await failure(() => new HttpClient({ ca: ROOT }).fetch(`https://127.0.0.1:${port}/`));
        expect(isConnectOrTimeout(error)).toBe(true);
        expect(OmzError.upstream("x", error).body().error.code).toBe("service_starting");
      }
    } finally {
      plain.close();
      silent.close();
    }
  });

  test("captureLeafCertificate reads the leaf whatever it is, without a request byte", async () => {
    for (const cert of [GOOD, CA_LEAF, EXPIRED]) {
      const server = await tlsServer(cert);
      try {
        const leaf = await captureLeafCertificate(`https://localhost:${server.port}/healthz`);
        expect(Buffer.from(leaf ?? [])).toEqual(new X509Certificate(cert).raw);
        await Bun.sleep(20);
        expect([server.handshakes(), server.bytes()]).toEqual([1, 0]);
      } finally {
        server.close();
      }
    }
    expect(await captureLeafCertificate("http://127.0.0.1:1/")).toBeUndefined();
    const port = await closedPort();
    const refused = await failure(() => captureLeafCertificate(`https://127.0.0.1:${port}/`));
    expect(isConnectOrTimeout(refused)).toBe(true);
  });
});

const PROXY_ENV = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];

/// Runs `build` while the environment holds `env` and no other proxy variable, as reqwest reads it at build.
function withEnv<T>(env: Record<string, string>, build: () => T): T {
  const saved = PROXY_ENV.map((name): [string, string | undefined] => [name, process.env[name]]);
  for (const name of PROXY_ENV) delete process.env[name];
  Object.assign(process.env, env);
  try {
    return build();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/// A proxy that answers plain requests itself and tunnels CONNECT to 127.0.0.1 unless `refuse` says otherwise.
async function proxyServer(refuse = false) {
  const heads: string[] = [];
  const server = net.createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", (data: Buffer) => {
      const head = data.toString("latin1");
      heads.push(head);
      if (!head.startsWith("CONNECT ")) {
        socket.end("HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nproxy");
        return;
      }
      if (refuse) {
        socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      const port = Number(head.split(" ")[1]?.split(":").at(-1));
      const upstream = net.connect(port, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on("error", () => socket.destroy());
    });
  });
  const port = await listening(server);
  return { heads, port, close: () => server.close() };
}

describe("proxies", () => {
  test("http destinations ask the proxy with its credentials; https ones tunnel; NO_PROXY ranges and noProxy go direct", async () => {
    const proxy = await proxyServer(true);
    const direct = await rawServer((_, socket) => socket.write("HTTP/1.1 200 OK\r\ncontent-length: 6\r\n\r\ndirect"));
    const at = `127.0.0.1:${proxy.port}`;
    const viaHttp = withEnv({ HTTP_PROXY: `http://u%40x:p%3Aw@${at}` }, () => new HttpClient({}));
    const viaHttps = withEnv({ HTTPS_PROXY: `u:p@${at}` }, () => new HttpClient({}));
    const viaAll = withEnv({ ALL_PROXY: `http://${at}` }, () => new HttpClient({}));
    const bypass = withEnv({ ALL_PROXY: `http://${at}`, NO_PROXY: "other.test, 127.0.0.0/8" }, () => new HttpClient({}));
    const off = withEnv({ ALL_PROXY: `http://${at}` }, () => new HttpClient({ noProxy: true }));
    const socks = withEnv({ ALL_PROXY: "socks5://127.0.0.1:1" }, () => new HttpClient({}));
    try {
      expect(await (await viaHttp.fetch("http://example.test:8080/get")).text()).toBe("proxy");
      const tunnel = await failure(() => viaHttps.fetch("https://example.test/get"));
      expect(tunnel).toBeInstanceOf(ProxyTunnelError);
      expect(isConnectOrTimeout(tunnel)).toBe(true);
      expect(await (await viaAll.fetch("http://example.test/all")).text()).toBe("proxy");
      expect(await (await bypass.fetch(`http://127.0.0.1:${direct.port}/direct`)).text()).toBe("direct");
      expect(await (await off.fetch(`http://127.0.0.1:${direct.port}/off`)).text()).toBe("direct");
      expect(await failure(() => socks.fetch("http://example.test/"))).toBeInstanceOf(ProxyTunnelError);
      const lines = proxy.heads.map((head) => head.split("\r\n"));
      expect(lines.map((head) => head[0])).toEqual([
        "GET http://example.test:8080/get HTTP/1.1",
        "CONNECT example.test:443 HTTP/1.1",
        "GET http://example.test/all HTTP/1.1",
      ]);
      expect([proxyAuth(lines[0]), proxyAuth(lines[1]), proxyAuth(lines[2])]).toEqual([`Basic ${btoa("u@x:p:w")}`, `Basic ${btoa("u:p")}`, undefined]);
      expect(direct.requests.length).toBe(2);
    } finally {
      for (const client of [viaHttp, viaHttps, viaAll, bypass, off, socks]) client.close();
      proxy.close();
      direct.close();
    }
  });

  test("a CONNECT tunnel carries TLS to the destination, checked as a direct connection is", async () => {
    const target = await tlsServer(GOOD);
    const caLeaf = await tlsServer(CA_LEAF);
    const proxy = await proxyServer();
    const env = { HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` };
    const trusting = withEnv(env, () => new HttpClient({ ca: ROOT }));
    const wrongPin = withEnv(env, () => new HttpClient({ pinned: "00".repeat(32) }));
    try {
      expect(await (await trusting.fetch(`https://localhost:${target.port}/t`)).text()).toBe("ok");
      expect(await (await trusting.fetch(`https://localhost:${target.port}/u`)).text()).toBe("ok");
      expect(target.handshakes()).toBe(1);
      const refused = await failure(() => trusting.fetch(`https://localhost:${caLeaf.port}/`));
      expect(codeOf(refused)).toBe("ERR_TLS_CERT_CA_USED_AS_END_ENTITY");
      const pin = await failure(() => wrongPin.fetch(`https://127.0.0.1:${target.port}/p`));
      expect(pin).toBeInstanceOf(PinMismatch);
      expect(isConnectOrTimeout(pin)).toBe(true);
      const leaf = await withEnv(env, () => captureLeafCertificate(`https://localhost:${caLeaf.port}/`));
      expect(Buffer.from(leaf ?? [])).toEqual(new X509Certificate(CA_LEAF).raw);
      await Bun.sleep(20);
      expect([caLeaf.bytes(), proxy.heads.map((head) => head.split("\r\n")[0])]).toEqual([
        0,
        [
          `CONNECT localhost:${target.port} HTTP/1.1`,
          `CONNECT localhost:${caLeaf.port} HTTP/1.1`,
          `CONNECT 127.0.0.1:${target.port} HTTP/1.1`,
          `CONNECT localhost:${caLeaf.port} HTTP/1.1`,
        ],
      ]);
      // Only the trusted client's two requests reached the destination.
      expect(target.bytes()).toBeGreaterThan(0);
    } finally {
      trusting.close();
      wrongPin.close();
      proxy.close();
      target.close();
      caLeaf.close();
    }
  });
});

/// The head of each request a raw server got, up to the blank line.
function headsOf(server: { requests: [number, string][] }): string[] {
  return server.requests.map(([, request]) => request.slice(0, request.indexOf("\r\n\r\n") + 4));
}

/// The header names of a request head, in order.
function headerNames(request: string | undefined): string[] {
  const text = request ?? "";
  return text.slice(0, text.indexOf("\r\n\r\n")).split("\r\n").slice(1).map((line) => line.slice(0, line.indexOf(":")));
}

describe("request heads", () => {
  test("values go byte for byte and names lower-case, in the caller's order, then defaults, host and the body size", async () => {
    const server = await rawServer((_, socket) => socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"));
    const client = new HttpClient({ userAgent: "probe/1" });
    const host = `127.0.0.1:${server.port}`;
    const at = `http://${host}/h`;
    const send = async (init: HttpInit): Promise<void> => void (await (await client.fetch(at, init)).arrayBuffer());
    try {
      await send({ method: "POST", headers: { "X-Key": " s e c ", "z-last": "1", authorization: "Bearer  tok\t", "a-first": "2" } });
      await send({ headers: [["Z-B", "1"], ["x-r", "a "], ["a-a", "2"], ["X-R", "\tb"]], body: "abc" });
      await send({ method: "PUT", headers: new Map<string, string | string[]>([["b", "1"], ["a", [" x", "y "]]]) });
      await send({ headers: new Headers({ "x-t": " trimmed\t" }) });
      expect(headsOf(server)).toEqual([
        `POST /h HTTP/1.1\r\nx-key:  s e c \r\nz-last: 1\r\nauthorization: Bearer  tok\t\r\na-first: 2\r\naccept: */*\r\nuser-agent: probe/1\r\nhost: ${host}\r\n\r\n`,
        `GET /h HTTP/1.1\r\nz-b: 1\r\nx-r: a \r\nx-r: \tb\r\na-a: 2\r\naccept: */*\r\nuser-agent: probe/1\r\nhost: ${host}\r\ncontent-length: 3\r\n\r\n`,
        `PUT /h HTTP/1.1\r\nb: 1\r\na:  x\r\na: y \r\naccept: */*\r\nuser-agent: probe/1\r\nhost: ${host}\r\n\r\n`,
        `GET /h HTTP/1.1\r\nx-t: trimmed\r\naccept: */*\r\nuser-agent: probe/1\r\nhost: ${host}\r\n\r\n`,
      ]);
      // No connection header, no framing for an empty body, and still one kept-alive connection.
      expect(server.requests.map(([connection]) => connection)).toEqual([1, 1, 1, 1]);
      for (const bad of [{ "x-a": "a\r\nx-b: b" }, { "x-a": "a\u0000" }, { "x a": "1" }] as Record<string, string>[]) {
        expect(await failure(() => client.fetch(at, { headers: bad }))).toBeInstanceOf(TypeError);
      }
      expect(server.requests.length).toBe(4);
    } finally {
      client.close();
      server.close();
    }
  });

  test("a multipart form's content-length goes right after its content type, before the defaults and host", async () => {
    const server = await rawServer((_, socket) => socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"));
    const client = new HttpClient({ userAgent: "probe/1" });
    const host = `127.0.0.1:${server.port}`;
    try {
      const form = new MultipartForm().text("title", "Notes");
      await (await client.fetch(`http://${host}/m`, { method: "POST", headers: [["x-a", "1"]], body: form })).arrayBuffer();
      const data = new FormData();
      data.append("a", "1");
      await (await client.fetch(`http://${host}/d`, { method: "POST", body: data })).arrayBuffer();
      await (await client.fetch(`http://${host}/u`, { method: "POST", body: new URLSearchParams([["a", "1"]]) })).arrayBuffer();
      const [multipart, formData, urlencoded] = server.requests.map(([, request]) => request);
      expect(headerNames(multipart)).toEqual(["x-a", "content-type", "content-length", "accept", "user-agent", "host"]);
      expect(headerNames(formData)).toEqual(["content-type", "content-length", "accept", "user-agent", "host"]);
      // A urlencoded form sets only its type; its length comes last, as hyper added it.
      expect(headerNames(urlencoded)).toEqual(["content-type", "accept", "user-agent", "host", "content-length"]);
      // The length is the body's.
      for (const request of [multipart, formData]) {
        const text = request ?? "";
        const end = text.indexOf("\r\n\r\n") + 4;
        expect(Number(/\ncontent-length: (\d+)/.exec(text.slice(0, end))?.[1])).toBe(text.length - end);
      }
    } finally {
      client.close();
      server.close();
    }
  });

  test("a URL's credentials go first, a caller's host and framing are kept, and another host gets no authorization", async () => {
    const server = await rawServer((request, socket) => {
      if (request.startsWith("GET /cross ")) socket.write(`HTTP/1.1 302 Found\r\nlocation: http://localhost:${server.port}/to\r\ncontent-length: 0\r\n\r\n`);
      else socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    });
    const client = new HttpClient({ defaultAccept: false });
    const host = `127.0.0.1:${server.port}`;
    try {
      await client.fetch(`http://u:p@${host}/basic`, { headers: [["x-a", "1"]] });
      await client.fetch(`http://${host}/own`, { method: "POST", headers: [["host", "h.test "], ["content-length", "0"]] });
      await client.fetch(`http://${host}/cross`, { headers: [["Authorization", " Bearer t\t"], ["cookie", "c=1"], ["x-a", "1"]] });
      expect(headsOf(server)).toEqual([
        `GET /basic HTTP/1.1\r\nauthorization: Basic ${btoa("u:p")}\r\nx-a: 1\r\nhost: ${host}\r\n\r\n`,
        "POST /own HTTP/1.1\r\nhost: h.test \r\ncontent-length: 0\r\n\r\n",
        `GET /cross HTTP/1.1\r\nauthorization:  Bearer t\t\r\ncookie: c=1\r\nx-a: 1\r\nhost: ${host}\r\n\r\n`,
        `GET /to HTTP/1.1\r\nx-a: 1\r\nreferer: http://${host}/cross\r\nhost: localhost:${server.port}\r\n\r\n`,
      ]);
    } finally {
      client.close();
      server.close();
    }
  });

  test("a request that failed after the client sent it a second time says so; one never sent twice does not", async () => {
    // The first request is answered; every later one is read, then its connection closed without an answer.
    let answered = false;
    const server = await rawServer((_, socket) => {
      if (answered) {
        socket.destroy();
        return;
      }
      answered = true;
      socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
    });
    const client = new HttpClient({});
    try {
      const at = `http://127.0.0.1:${server.port}`;
      expect(await (await client.fetch(`${at}/first`)).text()).toBe("ok");
      await Bun.sleep(20);
      const error = await failure(() => client.fetch(`${at}/twice`, { method: "PUT", body: "twice" }));
      expect(error).toBeInstanceOf(Error);
      expect(wasResent(error)).toBe(true);
      // Two copies at most: the one the pooled connection dropped and the resend, never a third.
      expect(server.requests.map(([connection, request]) => [connection, request.split("\r\n")[0], request.endsWith("twice")])).toEqual([
        [1, "GET /first HTTP/1.1", false],
        [1, "PUT /twice HTTP/1.1", true],
        [2, "PUT /twice HTTP/1.1", true],
      ]);
      const fresh = new HttpClient({});
      const once = await failure(() => fresh.fetch(`${at}/once`));
      fresh.close();
      expect([once instanceof Error, wasResent(once)]).toEqual([true, false]);
      const closed = await closedPort();
      const refused = await failure(() => client.fetch(`http://127.0.0.1:${closed}/`));
      expect([refused instanceof Error, wasResent(refused), wasResent(undefined), wasResent("x")]).toEqual([true, false, false, false]);
    } finally {
      client.close();
      server.close();
    }
  });
});

/// Heap one request may keep and still count as keeping nothing; a request whose Response stays reachable keeps 7 KiB.
const KEPT_PER_REQUEST = 200;

/// Objects of one type one request may add and still count as adding none. A request that keeps one adds one.
const OBJECTS_PER_REQUEST = 0.5;

/// `one` eight times at once, so the waits on the loopback overlap.
function eight(one: () => Promise<void>): () => Promise<void> {
  return async () => {
    await Promise.all(Array.from({ length: 8 }, one));
  };
}

describe("memory", () => {
  test("a body read after its Response is collected streams to its end: re-wrapped as a proxy does, or through a reader", async () => {
    const chunk = "chunk\n";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        let sent = 0;
        let timer: ReturnType<typeof setInterval> | undefined;
        const body = new ReadableStream<Uint8Array>({
          start: (controller) => {
            timer = setInterval(() => {
              controller.enqueue(new TextEncoder().encode(chunk));
              sent += 1;
              if (sent === 20) {
                clearInterval(timer);
                controller.close();
              }
            }, 20);
          },
          cancel: () => clearInterval(timer),
        });
        return new Response(body);
      },
    });
    const client = new HttpClient({});
    const url = `http://127.0.0.1:${server.port}/slow`;
    // Only the body is kept; the Response it came in is garbage from here on.
    const rewrapped = async (): Promise<Response> => {
      const upstream = await client.fetch(url);
      return new Response(upstream.body, { status: upstream.status });
    };
    const reader = async () => {
      const body = (await client.fetch(url)).body;
      if (body === null) throw new Error("no body");
      return body.getReader();
    };
    try {
      const proxied = (await rewrapped()).text();
      const kept = await reader();
      for (let round = 0; round < 10; round += 1) {
        Bun.gc(true);
        await Bun.sleep(30);
      }
      expect(await proxied).toBe(chunk.repeat(20));
      let text = "";
      for (let read = await kept.read(); !read.done; read = await kept.read()) text += new TextDecoder().decode(read.value);
      expect(text).toBe(chunk.repeat(20));
    } finally {
      client.close();
      server.stop(true);
    }
  });

  describe("a request keeps nothing", () => {
    let server: ReturnType<typeof Bun.serve> | undefined;
    let url = "";
    const client = new HttpClient();
    const heap = new KeptObjects();
    // As the /healthz probes: a total timeout of its own and the body cancelled unread, which closes the connection.
    const cancel = async (): Promise<void> => {
      const response = await client.fetch(url, { timeoutMs: 2000 });
      await response.body?.cancel();
    };
    // Read to the end on a pooled connection, with a signal of the caller's.
    const read = async (): Promise<void> => {
      await (await client.fetch(url, { signal: new AbortController().signal })).text();
    };

    // The first requests load and compile what every later one uses, in a hook so the tests do not pay for it.
    beforeAll(async () => {
      server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("2026-12-20T00:00:00Z") });
      url = `http://127.0.0.1:${server.port}/alive`;
      for (let i = 0; i < 16; i += 1) {
        await eight(cancel)();
        await eight(read)();
      }
      // The first test starts from this reading.
      await heap.read();
    });
    afterAll(() => {
      client.close();
      void server?.stop(true);
    });

    test("once its body is cancelled", async () => {
      const kept = await heap.perCall(eight(cancel), 16);
      expect(kept.bytes / 8).toBeLessThan(KEPT_PER_REQUEST);
      expect(kept.objects / 8).toBeLessThan(OBJECTS_PER_REQUEST);
    });

    test("once its body is read", async () => {
      const kept = await heap.perCall(eight(read), 16);
      expect(kept.bytes / 8).toBeLessThan(KEPT_PER_REQUEST);
      expect(kept.objects / 8).toBeLessThan(OBJECTS_PER_REQUEST);
    });
  });
});
