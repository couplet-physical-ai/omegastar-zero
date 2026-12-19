import { describe, expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import net from "node:net";
import tls from "node:tls";

import { isConnectOrTimeout, OmzError } from "./error.ts";
import {
  BadScheme,
  HttpClient,
  type HttpClientOptions,
  type HttpInit,
  MultipartForm,
  MultipartPart,
  PinMismatch,
  ProxyTunnelError,
  RedirectError,
} from "./http.ts";
import { USER_AGENT } from "./version.ts";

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

describe("http", () => {
  test("a refused connection is a connect error", async () => {
    const port = await closedPort();
    const error = await failure(() => new HttpClient().fetch(`http://127.0.0.1:${port}/`));
    expect(isConnectOrTimeout(error)).toBe(true);
    expect(OmzError.upstream("keycloak", error).body().error.code).toBe("service_starting");
  });

  test("a reset after the connection was made is no connect error (502 upstream_error), as in reqwest", async () => {
    const server = net.createServer((socket) => {
      socket.once("data", () => socket.resetAndDestroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const error = await failure(() => new HttpClient().fetch(`http://127.0.0.1:${port}/`));
      expect(error).toBeInstanceOf(Error);
      expect(isConnectOrTimeout(error)).toBe(false);
      expect(OmzError.upstream("keycloak", error).body().error.code).toBe("upstream_error");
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
    expect(isConnectOrTimeout(error)).toBe(true);
  });

  test("the total timeout still applies to a slow answer", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch() {
        await Bun.sleep(2000);
        return new Response("late");
      },
    });
    try {
      const error = await failure(() => new HttpClient().fetch(`http://127.0.0.1:${server.port}/`, { timeoutMs: 200 }));
      expect(isConnectOrTimeout(error)).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("redirects are followed ten times at most, as reqwest", async () => {
    let hits = 0;
    const seen: (string | null)[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        const n = Number(url.searchParams.get("n") ?? "0");
        hits += 1;
        seen.push(request.method);
        const limit = Number(url.searchParams.get("limit"));
        if (n < limit) return new Response(null, { status: 302, headers: { location: `/?n=${n + 1}&limit=${limit}` } });
        return new Response(`done ${n}`);
      },
    });
    try {
      const client = new HttpClient();
      const ok = await client.fetch(`http://127.0.0.1:${server.port}/?n=0&limit=10`, { method: "POST", body: "x" });
      expect(await ok.text()).toBe("done 10");
      expect(seen.slice(0, 2)).toEqual(["POST", "GET"]);
      hits = 0;
      const error = await failure(() => client.fetch(`http://127.0.0.1:${server.port}/?n=0&limit=11`));
      expect(error).toBeInstanceOf(RedirectError);
      expect(hits).toBe(11);
      expect(isConnectOrTimeout(error)).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("a request opens one connection; a slow answer within the total limit still arrives", async () => {
    let connections = 0;
    const server = net.createServer((socket) => {
      connections += 1;
      socket.once("data", (data) => {
        const slow = String(data).startsWith("GET /slow");
        setTimeout(() => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok"), slow ? 400 : 0);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    try {
      const client = new HttpClient(undefined, 200);
      expect(await (await client.fetch(`http://127.0.0.1:${port}/fast`)).text()).toBe("ok");
      expect(connections).toBe(1);
      expect(await (await client.fetch(`http://127.0.0.1:${port}/slow`, { timeoutMs: 5000 })).text()).toBe("ok");
    } finally {
      server.close();
    }
  });
});

/// Every request a raw TCP server got, whole (head and body, as latin1 text), with the number of the connection
/// that carried it. Redirect paths answer as the reqwest probe's server did.
function captureServer() {
  const requests: [number, string][] = [];
  let connections = 0;
  let port = 0;
  const answer = (path: string, head: boolean): string => {
    let out = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok";
    if (path === "/redirect-302") out = "HTTP/1.1 302 Found\r\nlocation: /target-302#f\r\ncontent-length: 0\r\n\r\n";
    if (path === "/redirect-307") out = "HTTP/1.1 307 Temporary Redirect\r\nlocation: /target-307\r\ncontent-length: 0\r\n\r\n";
    if (path === "/redirect-303-head") out = "HTTP/1.1 303 See Other\r\nlocation: /target-303\r\ncontent-length: 0\r\n\r\n";
    if (path === "/redirect-cross") {
      out = `HTTP/1.1 302 Found\r\nlocation: http://localhost:${port}/target-cross\r\ncontent-length: 0\r\n\r\n`;
    }
    return head ? out.replace(/ok$/, "") : out;
  };
  const server = net.createServer((socket) => {
    connections += 1;
    const connection = connections;
    let buffer = Buffer.alloc(0);
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const text = buffer.toString("latin1");
        const end = text.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = text.slice(0, end);
        const length = /\ncontent-length: *(\d+)/i.exec(head);
        let total = end + 4;
        if (length) total += Number(length[1]);
        else if (/\ntransfer-encoding: *chunked/i.test(head)) {
          const last = text.indexOf("0\r\n\r\n", end + 4);
          if (last < 0) return;
          total = last + 5;
        }
        if (buffer.length < total) return;
        requests.push([connection, buffer.subarray(0, total).toString("latin1")]);
        buffer = buffer.subarray(total);
        socket.write(answer(head.split(" ")[1] ?? "", head.startsWith("HEAD ")));
      }
    });
  });
  return {
    requests,
    async listen(): Promise<number> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      port = (server.address() as net.AddressInfo).port;
      return port;
    },
    close: () => server.close(),
  };
}

/// What reqwest 0.13.5 (features json, rustls-no-provider, form, multipart, query, stream, http2; hyper 1.13.1,
/// hyper-util 0.1.21) sent to the server above, captured from a probe binary built against this repository's
/// Cargo.lock: `[connection, request]`, `{port}` and `{boundary}` standing for the server's port and the form's
/// boundary. Connection 1 is the client without a User-Agent, 2 the one with, 3 the cross-origin redirect target.
const REQWEST: [number, string][] = [
  [1, "GET /get-plain HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [2, "GET /get-ua HTTP/1.1\r\naccept: */*\r\nuser-agent: omegastar-zero/0.2.5\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [2, "GET /get-headers HTTP/1.1\r\nx-b: 2\r\nx-b: 3\r\nauthorization: Bearer t\r\naccept: application/json\r\nx-a: 1\r\nuser-agent: custom/1\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [1, "GET /get-query?a=1+2&b=x%2Fy*%7E HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [2, "POST /post-json HTTP/1.1\r\ncontent-type: application/json\r\naccept: */*\r\nuser-agent: omegastar-zero/0.2.5\r\nhost: 127.0.0.1:{port}\r\ncontent-length: 16\r\n\r\n{\"a\":1,\"b\":\"Ã©\"}"],
  [1, "POST /post-json-plain HTTP/1.1\r\ncontent-type: application/json\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\ncontent-length: 7\r\n\r\n{\"a\":1}"],
  [1, "POST /post-json-typed HTTP/1.1\r\ncontent-type: application/merge-patch+json\r\nx-a: 1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\ncontent-length: 3\r\n\r\n[1]"],
  [1, "POST /post-form HTTP/1.1\r\ncontent-type: application/x-www-form-urlencoded\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\ncontent-length: 45\r\n\r\ntoken=a+b%26c%3Dd&x=%C3%A9*%7E-._%21%27%28%29"],
  [2, "POST /post-form-ua HTTP/1.1\r\nx-a: 1\r\ncontent-type: application/x-www-form-urlencoded\r\naccept: */*\r\nuser-agent: omegastar-zero/0.2.5\r\nhost: 127.0.0.1:{port}\r\ncontent-length: 3\r\n\r\nk=v"],
  [1, "POST /post-bytes HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\ncontent-length: 3\r\n\r\n\u0001\u0002\u0003"],
  [1, "POST /post-string HTTP/1.1\r\ncontent-type: text/plain\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\ncontent-length: 5\r\n\r\nhello"],
  [1, "POST /post-empty HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [1, "PUT /put-empty-body HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [1, "DELETE /delete HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [2, "PATCH /patch-bytes HTTP/1.1\r\naccept: */*\r\nuser-agent: omegastar-zero/0.2.5\r\nhost: 127.0.0.1:{port}\r\ncontent-length: 2\r\n\r\nxy"],
  [1, "HEAD /head HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [1, "GET /get-body HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\ncontent-length: 1\r\n\r\nq"],
  [1, "POST /post-stream HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\ntransfer-encoding: chunked\r\n\r\n2\r\nab\r\n3\r\ncde\r\n0\r\n\r\n"],
  [1, "POST /post-stream-len HTTP/1.1\r\ncontent-length: 5\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\nabcde"],
  [2, "POST /multipart HTTP/1.1\r\ncontent-type: multipart/form-data; boundary={boundary}\r\ncontent-length: 802\r\naccept: */*\r\nuser-agent: omegastar-zero/0.2.5\r\nhost: 127.0.0.1:{port}\r\n\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\nNotes\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a b\\\"\\\\.pdf\"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"payload\"\r\nContent-Type: application/json\r\n\r\n{}\r\n--{boundary}\r\nContent-Disposition: form-data; name*=utf-8''na%C3%AFve%20name%2Fx\r\n\r\nv\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"raw\"\r\n\r\n\u0000ÿ\r\n--{boundary}--\r\n"],
  [1, "POST /multipart-empty HTTP/1.1\r\ncontent-type: multipart/form-data; boundary={boundary}\r\ncontent-length: 0\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [1, "POST /redirect-302 HTTP/1.1\r\nauthorization: x\r\ncontent-type: text/plain\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\ncontent-length: 1\r\n\r\nx"],
  [1, "GET /target-302 HTTP/1.1\r\nauthorization: x\r\naccept: */*\r\nreferer: http://127.0.0.1:{port}/redirect-302\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [1, "POST /redirect-307 HTTP/1.1\r\ncontent-type: text/plain\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\ncontent-length: 1\r\n\r\nx"],
  [1, "POST /target-307 HTTP/1.1\r\ncontent-type: text/plain\r\naccept: */*\r\nreferer: http://127.0.0.1:{port}/redirect-307\r\nhost: 127.0.0.1:{port}\r\ncontent-length: 1\r\n\r\nx"],
  [1, "HEAD /redirect-303-head HTTP/1.1\r\ncontent-type: text/plain\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [1, "HEAD /target-303 HTTP/1.1\r\naccept: */*\r\nreferer: http://127.0.0.1:{port}/redirect-303-head\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [1, "GET /redirect-cross HTTP/1.1\r\nauthorization: x\r\ncookie: c=1\r\nx-a: 1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [3, "GET /target-cross HTTP/1.1\r\naccept: */*\r\nx-a: 1\r\nreferer: http://127.0.0.1:{port}/redirect-cross\r\nhost: localhost:{port}\r\n\r\n"],
  [1, "GET /pool HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [1, "GET /pool HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
  [1, "GET /pool HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:{port}\r\n\r\n"],
];

function chunks(...parts: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });
}

describe("http wire format", () => {
  test("every request has the bytes reqwest sent, on the connections reqwest used", async () => {
    const capture = captureServer();
    const port = await capture.listen();
    const boundary = "5510ce6412d0ea19-2a2e233ad4da5354-6bd2ef7531ae123f-f5c532c4a0e9734b";
    const plain = new HttpClient({ connectTimeoutMs: 10_000, timeoutMs: 60_000 });
    const agent = new HttpClient({ userAgent: "omegastar-zero/0.2.5", connectTimeoutMs: 10_000, timeoutMs: 60_000 });
    const at = (path: string): string => `http://127.0.0.1:${port}/${path}`;
    const statuses: number[] = [];
    const run = async (client: HttpClient, path: string, init?: HttpInit): Promise<void> => {
      const response = await client.fetch(at(path), init);
      statuses.push(response.status);
      await response.arrayBuffer();
    };
    try {
      await run(plain, "get-plain");
      await run(agent, "get-ua");
      await run(agent, "get-headers", {
        headers: [
          ["X-B", "2"],
          ["authorization", "Bearer t"],
          ["accept", "application/json"],
          ["x-a", "1"],
          ["x-b", "3"],
          ["user-agent", "custom/1"],
        ],
      });
      await run(plain, `get-query?${new URLSearchParams([["a", "1 2"], ["b", "x/y*~"]])}`);
      const json = { "content-type": "application/json" };
      await run(agent, "post-json", { method: "POST", headers: json, body: JSON.stringify({ a: 1, b: "é" }) });
      await run(plain, "post-json-plain", { method: "POST", headers: json, body: '{"a":1}' });
      await run(plain, "post-json-typed", {
        method: "POST",
        headers: { "content-type": "application/merge-patch+json", "x-a": "1" },
        body: "[1]",
      });
      await run(plain, "post-form", {
        method: "POST",
        body: new URLSearchParams([["token", "a b&c=d"], ["x", "é*~-._!'()"]]),
      });
      await run(agent, "post-form-ua", { method: "POST", headers: { "x-a": "1" }, body: new URLSearchParams({ k: "v" }) });
      await run(plain, "post-bytes", { method: "POST", body: new Uint8Array([1, 2, 3]) });
      await run(plain, "post-string", { method: "POST", headers: { "content-type": "text/plain" }, body: "hello" });
      await run(plain, "post-empty", { method: "POST" });
      await run(plain, "put-empty-body", { method: "PUT", body: "" });
      await run(plain, "delete", { method: "DELETE" });
      await run(agent, "patch-bytes", { method: "PATCH", body: new TextEncoder().encode("xy") });
      await run(plain, "head", { method: "HEAD" });
      await run(plain, "get-body", { body: "q" });
      await run(plain, "post-stream", { method: "POST", body: chunks("ab", "cde") });
      await run(plain, "post-stream-len", { method: "POST", headers: { "content-length": "5" }, body: chunks("ab", "cde") });
      const form = new MultipartForm(boundary)
        .text("title", "Notes")
        .part("file", MultipartPart.bytes(new TextEncoder().encode("%PDF-1")).fileName('a b"\\.pdf').mimeStr("application/pdf"))
        .part("payload", MultipartPart.text("{}").mimeStr("application/json"))
        .text("naïve name/x", "v")
        .part("raw", MultipartPart.bytes(new Uint8Array([0, 255])));
      await run(agent, "multipart", { method: "POST", body: form });
      await run(plain, "multipart-empty", { method: "POST", body: new MultipartForm(boundary) });
      await run(plain, "redirect-302", {
        method: "POST",
        headers: { authorization: "x", "content-type": "text/plain" },
        body: "x",
      });
      await run(plain, "redirect-307", { method: "POST", headers: { "content-type": "text/plain" }, body: "x" });
      await run(plain, "redirect-303-head", { method: "HEAD", headers: { "content-type": "text/plain" } });
      await run(plain, "redirect-cross", { headers: { authorization: "x", cookie: "c=1", "x-a": "1" } });
      for (let i = 0; i < 3; i += 1) await run(plain, "pool");
      const expected = REQWEST.map(([connection, data]): [number, string] => [
        connection,
        data.replaceAll("{port}", String(port)).replaceAll("{boundary}", boundary),
      ]);
      expect(capture.requests).toEqual(expected);
      expect(new Set(statuses)).toEqual(new Set([200]));
    } finally {
      plain.close();
      agent.close();
      capture.close();
    }
  });
});

/// A raw server: `answer` gets each request head (latin1) and its socket; every head is kept with its connection.
async function rawServer(answer: (head: string, socket: net.Socket) => void) {
  const heads: [number, string][] = [];
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    const connection = connections;
    socket.on("error", () => undefined);
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = buffer.slice(0, end + 4);
      buffer = buffer.slice(end + 4);
      heads.push([connection, head]);
      answer(head, socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return { heads, port, connections: () => connections, close: () => server.close() };
}

describe("http client", () => {
  test("the core client says its user agent; a built client without one says none", async () => {
    const server = await rawServer((_, socket) => socket.write("HTTP/1.1 204 No Content\r\n\r\n"));
    const core = new HttpClient();
    const bare = new HttpClient({});
    try {
      expect((await core.fetch(`http://127.0.0.1:${server.port}/a`)).status).toBe(204);
      expect((await bare.fetch(`http://127.0.0.1:${server.port}/b`)).status).toBe(204);
      expect(server.heads.map(([, head]) => head)).toEqual([
        `GET /a HTTP/1.1\r\naccept: */*\r\nuser-agent: ${USER_AGENT}\r\nhost: 127.0.0.1:${server.port}\r\n\r\n`,
        `GET /b HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:${server.port}\r\n\r\n`,
      ]);
    } finally {
      core.close();
      bare.close();
      server.close();
    }
  });

  test("default headers follow accept and user-agent; the request's own win", async () => {
    const server = await rawServer((_, socket) => socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"));
    const client = new HttpClient({ userAgent: "probe/1", defaultHeaders: { "X-Token": "t", accept: "text/plain" } });
    try {
      await client.fetch(`http://127.0.0.1:${server.port}/`, { headers: { "x-token": "mine" } });
      expect(server.heads.map(([, head]) => head)).toEqual([
        `GET / HTTP/1.1\r\nx-token: mine\r\naccept: text/plain\r\nuser-agent: probe/1\r\nhost: 127.0.0.1:${server.port}\r\n\r\n`,
      ]);
    } finally {
      client.close();
      server.close();
    }
  });

  test("a kept-alive connection the upstream closed fails once, and the retry opens a new one", async () => {
    // As omz-connections' proxy_retries_once_on_a_kept_alive_connection_the_upstream_closed: each connection
    // answers one request, then reads the next and closes without an answer.
    const bodies: string[] = [];
    const answered = new WeakSet<net.Socket>();
    const server = await rawServer((head, socket) => {
      if (answered.has(socket)) {
        socket.destroy();
        return;
      }
      answered.add(socket);
      bodies.push(head.split(" ")[1] ?? "");
      socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
    });
    const client = new HttpClient({});
    let failures = 0;
    try {
      for (const body of ["first", "second", "third"]) {
        const send = () => client.fetch(`http://127.0.0.1:${server.port}/${body}`, { method: "POST" });
        let response: Response;
        try {
          response = await send();
        } catch {
          failures += 1;
          response = await send();
        }
        expect(await response.text()).toBe("ok");
        await Bun.sleep(50);
      }
      expect(server.connections()).toBe(3);
      expect(failures).toBe(2);
      expect(bodies).toEqual(["/first", "/second", "/third"]);
    } finally {
      client.close();
      server.close();
    }
  });

  test("bodies arrive as sent: no decoding, every header kept, the final url set", async () => {
    const packed = gzipSync("hello");
    const server = await rawServer((head, socket) => {
      if (head.startsWith("GET /go ")) {
        socket.write("HTTP/1.1 301 Moved\r\nlocation: /gz\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      socket.write(
        `HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\nset-cookie: a=1\r\nset-cookie: b=2\r\ncontent-length: ${packed.length}\r\n\r\n`,
      );
      socket.write(packed);
    });
    const client = new HttpClient({});
    try {
      const response = await client.fetch(`http://127.0.0.1:${server.port}/go`);
      expect(response.url).toBe(`http://127.0.0.1:${server.port}/gz`);
      expect(response.redirected).toBe(true);
      expect(response.headers.get("content-encoding")).toBe("gzip");
      expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(packed);
      expect(server.connections()).toBe(1);
    } finally {
      client.close();
      server.close();
    }
  });

  test("a body cut short fails, and the total timeout covers the body", async () => {
    const server = await rawServer((head, socket) => {
      socket.write("HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\nabc");
      if (head.startsWith("GET /short ")) socket.end();
    });
    const client = new HttpClient({});
    try {
      const short = await client.fetch(`http://127.0.0.1:${server.port}/short`);
      expect(await failure(() => short.text())).toBeInstanceOf(Error);
      const slow = await client.fetch(`http://127.0.0.1:${server.port}/slow`, { timeoutMs: 200 });
      const reader = slow.body?.getReader();
      expect(new TextDecoder().decode((await reader?.read())?.value)).toBe("abc");
      const error = await failure(async () => reader?.read());
      expect(isConnectOrTimeout(error)).toBe(true);
    } finally {
      client.close();
      server.close();
    }
  });

  test("redirect policies: none, limited, no referer, and only http(s) targets", async () => {
    const server = await rawServer((head, socket) => {
      const path = head.split(" ")[1] ?? "";
      if (path === "/ftp") socket.write("HTTP/1.1 302 Found\r\nlocation: ftp://x/\r\ncontent-length: 0\r\n\r\n");
      else if (path.startsWith("/hop")) {
        socket.write(`HTTP/1.1 302 Found\r\nlocation: /hop${Number(path.slice(4)) + 1}\r\ncontent-length: 0\r\n\r\n`);
      } else socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
    });
    const at = (path: string): string => `http://127.0.0.1:${server.port}${path}`;
    const none = new HttpClient({ redirect: "none" });
    const two = new HttpClient({ redirect: 2, referer: false });
    try {
      expect((await none.fetch(at("/hop0"))).status).toBe(302);
      server.heads.length = 0;
      const error = await failure(() => two.fetch(at("/hop0")));
      expect(error).toBeInstanceOf(RedirectError);
      expect((error as Error).message).toBe(`error following redirect for url (${at("/hop2")})`);
      expect(server.heads.map(([, head]) => head)).toEqual(
        [0, 1, 2].map((n) => `GET /hop${n} HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:${server.port}\r\n\r\n`),
      );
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

  test("without idle connections kept, each request opens its own; a lookup picks the address", async () => {
    const server = await rawServer((_, socket) => socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"));
    const looked: string[] = [];
    const client = new HttpClient({
      poolMaxIdlePerHost: 0,
      lookup: (hostname, options, callback) => {
        looked.push(hostname);
        const answer = callback as (error: Error | null, address: unknown, family?: number) => void;
        if (options.all === true) answer(null, [{ address: "127.0.0.1", family: 4 }]);
        else answer(null, "127.0.0.1", 4);
      },
    });
    try {
      await client.fetch(`http://example.test:${server.port}/1`);
      await client.fetch(`http://example.test:${server.port}/2`);
      expect(server.connections()).toBe(2);
      expect(looked).toEqual(["example.test", "example.test"]);
      expect(server.heads.map(([, head]) => head)).toEqual([
        `GET /1 HTTP/1.1\r\naccept: */*\r\nhost: example.test:${server.port}\r\n\r\n`,
        `GET /2 HTTP/1.1\r\naccept: */*\r\nhost: example.test:${server.port}\r\n\r\n`,
      ]);
    } finally {
      client.close();
      server.close();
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

  test("a FormData body goes as reqwest's multipart form", async () => {
    const data = new FormData();
    data.append("a", "1");
    data.append("f", new File(["xy"], "n.txt", { type: "Text/Plain" }));
    const form = await MultipartForm.fromFormData(data, "b");
    expect(new TextDecoder().decode(form.bytes())).toBe(
      '--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n' +
        '--b\r\nContent-Disposition: form-data; name="f"; filename="n.txt"\r\nContent-Type: text/plain\r\n\r\nxy\r\n' +
        "--b--\r\n",
    );
  });
});

// A leaf for 127.0.0.1 and localhost issued by a test root (testdata/tls, see mk.sh); test use only. A CA
// certificate used as the server's own would be refused, as webpki refused it.
const TEST_ROOT = readFileSync(join(import.meta.dir, "testdata", "tls", "root.pem"), "utf8");
const TEST_CERT = readFileSync(join(import.meta.dir, "testdata", "tls", "good.pem"), "utf8");
const TEST_KEY = TEST_CERT;

describe("https", () => {
  test("trust: added roots, a pinned leaf, invalid certificates allowed, and the same head as over TCP", async () => {
    const seen: { alpn: string | false | null; sni: string | null; head: string }[] = [];
    let connections = 0;
    const server = tls.createServer({ cert: TEST_CERT, key: TEST_KEY, ALPNProtocols: ["h2", "http/1.1"] }, (socket) => {
      connections += 1;
      socket.on("error", () => undefined);
      socket.on("data", (data) => {
        const name = (socket as tls.TLSSocket & { servername?: unknown }).servername;
        seen.push({ alpn: socket.alpnProtocol, sni: typeof name === "string" ? name : null, head: data.toString("latin1") });
        socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    const der = new X509Certificate(TEST_CERT).raw;
    const pin = createHash("sha256").update(der).digest("hex");
    const clients = {
      trusting: new HttpClient({ ca: TEST_ROOT }),
      der: new HttpClient({ ca: [new X509Certificate(TEST_ROOT).raw] }),
      pinned: new HttpClient({ pinned: pin }),
      wrongPin: new HttpClient({ pinned: `${pin.slice(0, -2)}00` }),
      insecure: new HttpClient({ acceptInvalidCerts: true }),
      strict: new HttpClient({}),
    };
    try {
      const base = `https://127.0.0.1:${port}`;
      expect(await (await clients.trusting.fetch(`${base}/a`)).text()).toBe("ok");
      expect(await (await clients.trusting.fetch(`${base}/a`)).text()).toBe("ok");
      expect(await (await clients.trusting.fetch(`https://localhost:${port}/b`)).text()).toBe("ok");
      expect(await (await clients.der.fetch(`${base}/c`)).text()).toBe("ok");
      expect(await (await clients.pinned.fetch(`${base}/d`)).text()).toBe("ok");
      expect(await (await clients.insecure.fetch(`${base}/e`)).text()).toBe("ok");
      const wrongPin = await failure(() => clients.wrongPin.fetch(`${base}/f`));
      expect(wrongPin).toBeInstanceOf(PinMismatch);
      const untrusted = await failure(() => clients.strict.fetch(`${base}/g`));
      expect(untrusted).toBeInstanceOf(Error);
      // Certificate failures are connect errors in reqwest (the TLS handshake is part of hyper-util's connector):
      // 503 service_starting, not 502.
      for (const error of [wrongPin, untrusted]) {
        expect(isConnectOrTimeout(error)).toBe(true);
        expect(OmzError.upstream("keycloak", error).body().error.code).toBe("service_starting");
      }
      expect(seen).toEqual([
        { alpn: "http/1.1", sni: null, head: `GET /a HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:${port}\r\n\r\n` },
        { alpn: "http/1.1", sni: null, head: `GET /a HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:${port}\r\n\r\n` },
        { alpn: "http/1.1", sni: "localhost", head: `GET /b HTTP/1.1\r\naccept: */*\r\nhost: localhost:${port}\r\n\r\n` },
        { alpn: "http/1.1", sni: null, head: `GET /c HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:${port}\r\n\r\n` },
        { alpn: "http/1.1", sni: null, head: `GET /d HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:${port}\r\n\r\n` },
        { alpn: "http/1.1", sni: null, head: `GET /e HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:${port}\r\n\r\n` },
      ]);
      // Handshakes the server finished: /a twice on one connection, /b, /c, /d, /e, and the wrong pin, which then
      // sent nothing; the client refusing the untrusted certificate never finished its handshake.
      expect(connections).toBe(6);
    } finally {
      for (const client of Object.values(clients)) client.close();
      server.close();
    }
  });
});

const PROXY_ENV = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "REQUEST_METHOD"];

/// A client built while the environment holds `env` (and no other proxy variable), as reqwest reads it at build.
function clientWithEnv(env: Record<string, string>, options: HttpClientOptions): HttpClient {
  const saved = PROXY_ENV.map((name): [string, string | undefined] => [name, process.env[name]]);
  for (const name of PROXY_ENV) delete process.env[name];
  Object.assign(process.env, env);
  try {
    return new HttpClient(options);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("proxies and credentials", () => {
  test("credentials in the URL become the first authorization header, as reqwest sent them", async () => {
    const server = await rawServer((_, socket) => socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"));
    const client = new HttpClient({ userAgent: "omegastar-zero/0.2.5", noProxy: true });
    const headers: [string, string][] = [
      ["X-B", "2"],
      ["authorization", "Bearer t"],
      ["accept", "application/json"],
      ["x-a", "1"],
      ["x-b", "3"],
      ["user-agent", "custom/1"],
    ];
    try {
      await client.fetch(`http://us%20er:p%C3%A9@127.0.0.1:${server.port}/get-headers`, { headers });
      await client.fetch(`http://solo@127.0.0.1:${server.port}/get-headers`, { headers });
      // reqwest 0.13.5's bytes for the same two requests.
      const rest = "x-b: 2\r\nx-b: 3\r\naccept: application/json\r\nx-a: 1\r\nuser-agent: custom/1\r\n";
      expect(server.heads.map(([, head]) => head)).toEqual([
        `GET /get-headers HTTP/1.1\r\nauthorization: Basic dXMgZXI6cMOp\r\nauthorization: Bearer t\r\n${rest}host: 127.0.0.1:${server.port}\r\n\r\n`,
        `GET /get-headers HTTP/1.1\r\nauthorization: Basic c29sbzo=\r\nauthorization: Bearer t\r\n${rest}host: 127.0.0.1:${server.port}\r\n\r\n`,
      ]);
    } finally {
      client.close();
      server.close();
    }
  });

  test("the environment's proxies get what reqwest sent them", async () => {
    const server = await rawServer((head, socket) => {
      if (head.startsWith("CONNECT ")) socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
      else socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
    });
    const proxy = `127.0.0.1:${server.port}`;
    const options = { userAgent: "omegastar-zero/0.2.5" };
    const viaHttp = clientWithEnv({ HTTP_PROXY: `http://u%40x:p%3Aw@${proxy}` }, options);
    const viaHttps = clientWithEnv({ HTTPS_PROXY: `http://u:p@${proxy}` }, options);
    const lower = clientWithEnv({ https_proxy: proxy }, options);
    const bypass = clientWithEnv({ ALL_PROXY: proxy, NO_PROXY: "other.test, 127.0.0.0/8" }, options);
    const bare = clientWithEnv({ HTTPS_PROXY: `http://u:p@${proxy}` }, {});
    const off = clientWithEnv({ ALL_PROXY: proxy }, { noProxy: true });
    try {
      expect(await (await viaHttp.fetch("http://example.test:8080/get-ua")).text()).toBe("ok");
      expect(await failure(() => viaHttps.fetch("https://example.test/get-ua"))).toBeInstanceOf(ProxyTunnelError);
      expect(await failure(() => lower.fetch("https://example.test:8443/get-ua"))).toBeInstanceOf(ProxyTunnelError);
      expect(await failure(() => bare.fetch("https://[::1]/x"))).toBeInstanceOf(ProxyTunnelError);
      const direct = await rawServer((_, socket) => socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n"));
      try {
        expect((await bypass.fetch(`http://127.0.0.1:${direct.port}/direct`)).status).toBe(200);
        expect((await off.fetch(`http://127.0.0.1:${direct.port}/off`)).status).toBe(200);
        expect(direct.heads.length).toBe(2);
      } finally {
        direct.close();
      }
      // The first three are reqwest 0.13.5's bytes against the same proxy environment.
      expect(server.heads.map(([, head]) => head)).toEqual([
        "GET http://example.test:8080/get-ua HTTP/1.1\r\naccept: */*\r\nuser-agent: omegastar-zero/0.2.5\r\nproxy-authorization: Basic dUB4OnA6dw==\r\nhost: example.test:8080\r\n\r\n",
        "CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\nuser-agent: omegastar-zero/0.2.5\r\nproxy-authorization: Basic dTpw\r\n\r\n",
        "CONNECT example.test:8443 HTTP/1.1\r\nHost: example.test:8443\r\nuser-agent: omegastar-zero/0.2.5\r\n\r\n",
        "CONNECT [::1]:443 HTTP/1.1\r\nHost: [::1]:443\r\nProxy-Authorization: Basic dTpw\r\n\r\n",
      ]);
    } finally {
      for (const client of [viaHttp, viaHttps, lower, bypass, bare, off]) client.close();
      server.close();
    }
  });

  test("a CONNECT tunnel carries TLS to the destination", async () => {
    const seen: string[] = [];
    const target = tls.createServer({ cert: TEST_CERT, key: TEST_KEY }, (socket) => {
      socket.on("error", () => undefined);
      socket.on("data", (data) => {
        seen.push(data.toString("latin1"));
        socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
      });
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", () => resolve()));
    const targetPort = (target.address() as net.AddressInfo).port;
    const proxy = await rawServer((head, socket) => {
      expect(head).toBe(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
      socket.removeAllListeners("data");
      const upstream = net.connect(targetPort, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on("error", () => socket.destroy());
    });
    const client = clientWithEnv({ HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` }, { ca: TEST_ROOT });
    try {
      expect(await (await client.fetch(`https://127.0.0.1:${targetPort}/t`)).text()).toBe("ok");
      expect(await (await client.fetch(`https://127.0.0.1:${targetPort}/u`)).text()).toBe("ok");
      expect(seen).toEqual([
        `GET /t HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:${targetPort}\r\n\r\n`,
        `GET /u HTTP/1.1\r\naccept: */*\r\nhost: 127.0.0.1:${targetPort}\r\n\r\n`,
      ]);
      expect(proxy.connections()).toBe(1);
    } finally {
      client.close();
      proxy.close();
      target.close();
    }
  });
});
