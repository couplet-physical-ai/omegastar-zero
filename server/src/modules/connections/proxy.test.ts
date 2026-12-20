// Tests proxy behavior, reqwest-compatible client behavior, and local URL and header construction.

import { describe, expect, test } from "bun:test";
import net from "node:net";

import { HttpClient } from "../../core/index.ts";
import {
  applyAuth,
  errorChain,
  fetchUpstream,
  type HeaderMap,
  headerMap,
  makeUrl,
  parsePathAndQuery,
  retryable,
  stripHopByHop,
  stripRequestHeaders,
  UpstreamError,
  validPath,
} from "./proxy.ts";
import type { ConnectionRow } from "./rows.ts";

/// `outer` caused by `inner` caused by … `root`.
function layers(texts: string[]): Error {
  let error: Error | undefined;
  for (const text of texts.toReversed()) {
    error = error === undefined ? new Error(text) : new Error(text, { cause: error });
  }
  return error as Error;
}

async function failure(url: string, timeoutMs: number): Promise<UpstreamError> {
  try {
    const response = await fetchUpstream(new HttpClient(), url, "GET", new Headers(), new Uint8Array(), timeoutMs);
    await response.body?.cancel();
  } catch (error) {
    if (error instanceof UpstreamError) return error;
    throw error;
  }
  throw new Error("expected a failure");
}

/// A raw TCP server; `stop` closes it and every socket it accepted.
interface Raw {
  server: net.Server;
  stop: () => void;
}

function listen(onConnection: (socket: net.Socket) => void): Promise<Raw> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    onConnection(socket);
  });
  const stop = () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, stop })));
}

function portOf(raw: Raw): number {
  return (raw.server.address() as net.AddressInfo).port;
}

function row(base_url: string): ConnectionRow {
  return {
    id: "0190b6d6-8a6e-7000-8000-000000000001",
    name: "Files",
    slug: "files",
    description: "",
    base_url,
    auth_kind: "query",
    auth_parameter: "access_token",
    secret_ciphertext: null,
  };
}

describe("proxy", () => {
  test("error_chain_joins_every_source_once", () => {
    expect(errorChain(layers(["outer"]))).toBe("outer");
    expect(errorChain(layers(["outer", "inner", "root"]))).toBe("outer: inner: root");
    expect(errorChain(layers(["send: io", "io", "reset"]))).toBe("send: io: reset");
  });

  test("only_failures_before_a_response_are_retried", async () => {
    const closedServer = await listen(() => {});
    const closed = portOf(closedServer);
    await new Promise((resolve) => closedServer.server.close(resolve));
    const refused = await failure(`http://127.0.0.1:${closed}/`, 5_000);
    expect(retryable(refused)).toBe(true);

    // The client opens a bare TCP connection first (the connect-timeout check), so the servers act per request:
    // one drops the connection once a request arrives, the other never answers.
    const hangUp = await listen((socket) => socket.once("data", () => socket.destroy()));
    const closedEarly = await failure(`http://127.0.0.1:${portOf(hangUp)}/`, 5_000);
    expect(closedEarly.isConnect()).toBe(false);
    expect(retryable(closedEarly)).toBe(true);
    const silent = await listen(() => {});
    const timedOut = await failure(`http://127.0.0.1:${portOf(silent)}/`, 100);
    expect(timedOut.isTimeout()).toBe(true);
    expect(retryable(timedOut)).toBe(false);
    hangUp.stop();
    silent.stop();

    const invalid = await failure("http://", 5_000);
    expect(invalid.kind).toBe("builder");
    expect(retryable(invalid)).toBe(false);
  });

  test("failure texts name the cause and never the URL", async () => {
    const closedServer = await listen(() => {});
    const closed = portOf(closedServer);
    await new Promise((resolve) => closedServer.server.close(resolve));
    const refused = await failure(`http://127.0.0.1:${closed}/v1/items?access_token=query-secret-value`, 5_000);
    const text = errorChain(refused);
    expect(refused.kind).toBe("request");
    expect(refused.isConnect()).toBe(true);
    expect(text).not.toBe("");
    expect(text).not.toContain("query-secret-value");
  });

  test("redirects stop after ten follow-ups and are not retried", async () => {
    let hits = 0;
    const looping = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        hits += 1;
        return new Response(null, { status: 302, headers: { location: "/v1/items" } });
      },
    });
    try {
      const error = await failure(`http://127.0.0.1:${looping.port}/v1/items`, 5_000);
      expect(error.kind).toBe("redirect");
      expect(errorChain(error)).not.toContain("/v1/items");
      expect(retryable(error)).toBe(false);
      expect(hits).toBe(11);
    } finally {
      await looping.stop(true);
    }
  });

  test("redirects keep or drop the body and credentials as reqwest did", async () => {
    const seen: { method: string; path: string; body: string; auth: string | null; referer: string | null }[] = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        seen.push({
          method: request.method,
          path: url.pathname,
          body: await request.text(),
          auth: request.headers.get("authorization"),
          referer: request.headers.get("referer"),
        });
        if (url.pathname === "/temporary") return new Response(null, { status: 307, headers: { location: "/found" } });
        if (url.pathname === "/found") return new Response(null, { status: 302, headers: { location: "/done" } });
        return new Response("done");
      },
    });
    try {
      const headers = new Headers({ authorization: "Bearer token", "content-type": "text/plain" });
      const body = new Uint8Array(Buffer.from("payload"));
      const base = `http://127.0.0.1:${upstream.port}`;
      const response = await fetchUpstream(new HttpClient(), `${base}/temporary?x=1`, "POST", headers, body, 5_000);
      expect(await response.text()).toBe("done");
      expect(seen).toEqual([
        { method: "POST", path: "/temporary", body: "payload", auth: "Bearer token", referer: null },
        { method: "POST", path: "/found", body: "payload", auth: "Bearer token", referer: `${base}/temporary?x=1` },
        { method: "GET", path: "/done", body: "", auth: "Bearer token", referer: `${base}/found` },
      ]);
    } finally {
      await upstream.stop(true);
    }
  });

  test("a GET with a body is sent as it is, without decoding the answer", async () => {
    let received = "";
    const upstream = await listen((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("latin1");
        const end = buffer.indexOf("\r\n\r\n");
        if (end === -1) return;
        const length = Number(/content-length:\s*(\d+)/i.exec(buffer.slice(0, end))?.[1] ?? 0);
        if (buffer.length < end + 4 + length) return;
        received = buffer;
        socket.end("HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: 4\r\nconnection: close\r\n\r\nabcd");
      });
    });
    try {
      const url = `http://127.0.0.1:${portOf(upstream)}/search`;
      const body = new Uint8Array(Buffer.from('{"q":1}'));
      const response = await fetchUpstream(new HttpClient(), url, "GET", new Headers(), body, 5_000);
      expect(response.headers.get("content-encoding")).toBe("gzip");
      expect(Buffer.from(await response.arrayBuffer()).toString("latin1")).toBe("abcd");
      expect(received.startsWith("GET /search HTTP/1.1\r\n")).toBe(true);
      expect(received.endsWith('\r\n\r\n{"q":1}')).toBe(true);
      expect(received.toLowerCase()).toContain("accept: */*");
      expect(received.toLowerCase()).not.toContain("accept-encoding");
    } finally {
      upstream.stop();
    }
  });

  test("paths with traversal, encoded separators or control bytes are refused", () => {
    for (const ok of ["", "v1/items", "/v1/items", "a/./b", "a..b/c", "%41"]) expect(validPath(ok), ok).toBe(true);
    for (const bad of ["../secrets", "a/../b", "a\\b", "a\u0000b", "a\u007fb", "%2e%2e/x", "a%2Fb", "a%5Cb", "%2E"]) {
      expect(validPath(bad), bad).toBe(false);
    }
  });

  test("tool paths parse as http's PathAndQuery", () => {
    expect(parsePathAndQuery("/v1/items")).toEqual({ query: null });
    expect(parsePathAndQuery("/v1/items?item=42")).toEqual({ query: "item=42" });
    expect(parsePathAndQuery("/v1/items?")).toEqual({ query: "" });
    expect(parsePathAndQuery("/v1/items?a=1#frag")).toEqual({ query: "a=1" });
    expect(parsePathAndQuery("/v1#x?y")).toEqual({ query: null });
    expect(parsePathAndQuery("/a b")).toBeNull();
    expect(parsePathAndQuery("/a`b")).toBeNull();
    expect(parsePathAndQuery("/a<b")).toBeNull();
    expect(parsePathAndQuery("/a>b")).toBeNull();
    expect(parsePathAndQuery("/a?x<y")).toBeNull();
    expect(parsePathAndQuery("/a?x>y")).toBeNull();
    expect(parsePathAndQuery('/a?x="y"')).toBeNull();
    expect(parsePathAndQuery("/a<b#frag")).toBeNull();
    expect(parsePathAndQuery("/a#<b>")).toEqual({ query: null });
    expect(parsePathAndQuery("/a?b c")).toBeNull();
    expect(parsePathAndQuery('/{"a"}?x=`|^')).toEqual({ query: "x=`|^" });
    expect(parsePathAndQuery(`/${"a".repeat(65_533)}`)).toEqual({ query: null });
    expect(parsePathAndQuery(`/${"a".repeat(65_534)}`)).toBeNull();
  });

  test("upstream URLs join the base, the path and the caller's query", () => {
    expect(makeUrl(row("https://files.example.test/api/"), "v1/items", null).href).toBe(
      "https://files.example.test/api/v1/items",
    );
    expect(makeUrl(row("https://files.example.test/api"), "", "a=1").href).toBe("https://files.example.test/api?a=1");
    expect(makeUrl(row("https://files.example.test"), "/a b", "").href).toBe("https://files.example.test/a%20b?");
    const url = makeUrl(row("https://files.example.test"), "x", "a=1");
    applyAuth(new Map(), url, "query", "s3cret &=+é", row("https://files.example.test"));
    expect(url.href).toBe("https://files.example.test/x?a=1&access_token=s3cret+%26%3D%2B%C3%A9");
    const bare = makeUrl(row("https://files.example.test"), "x", "");
    applyAuth(new Map(), bare, "query", "s", row("https://files.example.test"));
    expect(bare.href).toBe("https://files.example.test/x?access_token=s");
  });

  test("credentials go where the sign-in kind wants them", () => {
    const url = new URL("https://files.example.test/x");
    const headers: HeaderMap = headerMap(new Headers({ authorization: "Bearer client", "x-service-key": "client" }));
    applyAuth(headers, url, "header", "server", { auth_parameter: "X-Service-Key" });
    expect(headers.get("x-service-key")).toEqual(["server"]);
    applyAuth(headers, url, "basic", "username:password", { auth_parameter: null });
    expect(headers.get("authorization")).toEqual(["Basic dXNlcm5hbWU6cGFzc3dvcmQ="]);
    applyAuth(headers, url, "bearer", "token", { auth_parameter: null });
    expect(headers.get("authorization")).toEqual(["Bearer token"]);
    // `HeaderMap::insert` keeps the place of a name already there; `HeaderValue::from_str` keeps spaces and tabs.
    expect([...headers.keys()]).toEqual(["authorization", "x-service-key"]);
    applyAuth(headers, url, "header", " spaced\tsecret ", { auth_parameter: "X-Service-Key" });
    expect(headers.get("x-service-key")).toEqual([" spaced\tsecret "]);
    applyAuth(headers, url, "bearer", " tok ", { auth_parameter: null });
    expect(headers.get("authorization")).toEqual(["Bearer  tok "]);
    // http 1.6 takes visible ASCII only: a secret with other characters is an invalid stored value.
    expect(() => applyAuth(headers, url, "bearer", "pässword", { auth_parameter: null })).toThrow(
      "stored authentication secret is invalid",
    );
    expect(() => applyAuth(headers, url, "bearer", null, { auth_parameter: null })).toThrow(
      "upstream secret is not configured",
    );
    expect(() => applyAuth(headers, url, "bearer", "bad\nvalue", { auth_parameter: null })).toThrow(
      "stored authentication secret is invalid",
    );
    expect(() => applyAuth(headers, url, "header", "s", { auth_parameter: null })).toThrow(
      "stored header authentication name is invalid",
    );
    applyAuth(headers, url, "none", null, { auth_parameter: null });
  });

  test("hop-by-hop and caller credentials are dropped", () => {
    const request = headerMap(new Headers({
      authorization: "Bearer client-api-key",
      connection: "x-client-hop, Keep-Alive",
      "x-client-hop": "discard-me",
      "keep-alive": "timeout=5",
      cookie: "a=1",
      origin: "https://app.example.test",
      "accept-encoding": "gzip",
      "content-type": "application/json",
    }));
    stripRequestHeaders(request);
    expect([...request.keys()]).toEqual(["content-type"]);
    const response = new Headers({
      connection: "x-upstream-hop",
      "x-upstream-hop": "discard-me",
      "keep-alive": "timeout=5",
      "content-length": "11",
      "content-encoding": "gzip",
    });
    response.append("set-cookie", "a=1");
    response.append("set-cookie", "b=2");
    stripHopByHop(response);
    expect([...response.keys()].toSorted()).toEqual(["content-encoding", "set-cookie", "set-cookie"]);
  });
});

