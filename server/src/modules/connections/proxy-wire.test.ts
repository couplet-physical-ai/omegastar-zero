// What the credential proxy sends upstream through core's client, against what reqwest 0.13.5 / hyper 1.13.1 sent
// for `state.http().request(method, url).headers(headers).timeout(30s).body(bytes)` (captured from a probe built
// with this repository's Cargo.lock).

import { describe, expect, test } from "bun:test";
import net from "node:net";

import { HttpClient } from "../../core/index.ts";
import { applyAuth, fetchUpstream, type HeaderMap, headerMap, retryable, stripRequestHeaders, UpstreamError } from "./proxy.ts";

/// A raw upstream that keeps each request once its connection goes quiet and answers 200 with no body.
async function capture() {
  const seen: string[] = [];
  const server = net.createServer((socket) => {
    let got = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      got += chunk.toString("latin1");
      clearTimeout(timer);
      timer = setTimeout(() => {
        seen.push(got);
        got = "";
        socket.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
      }, 150);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return { seen, port, close: () => server.close() };
}

const UA = "omegastar-zero/0.2.5";

describe("proxy on the wire", () => {
  test("empty bodies have no Content-Length, GET and HEAD bodies go sized, secrets keep their spaces", async () => {
    const server = await capture();
    const client = new HttpClient({ userAgent: UA, connectTimeoutMs: 10_000, timeoutMs: 60_000 });
    const base = `http://127.0.0.1:${server.port}`;
    const send = async (method: string, path: string, headers: HeaderMap, body: string): Promise<void> => {
      const response = await fetchUpstream(client, `${base}${path}`, method, headers, new TextEncoder().encode(body), 30_000);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    };
    try {
      const caller = headerMap(new Headers({ "content-type": "text/plain", host: "proxy.invalid", "content-length": "0" }));
      stripRequestHeaders(caller);
      const url = new URL(`${base}/v1/items?k=a+b`);
      applyAuth(caller, url, "header", " s e c ", { auth_parameter: "X-Key" });
      await send("POST", "/v1/items?k=a+b", caller, "");
      const bearer: HeaderMap = new Map();
      applyAuth(bearer, url, "bearer", " tok\t", { auth_parameter: null });
      await send("GET", "/p", bearer, "abc");
      await send("HEAD", "/p", new Map(), "abc");
      await send("PUT", "/p", new Map(), "");
      const tail = `accept: */*\r\nuser-agent: ${UA}\r\nhost: 127.0.0.1:${server.port}\r\n`;
      // The secrets keep every byte, edge whitespace included (`x-key:  s e c `, `Bearer  tok\t`), as v0.2.5 sent them.
      expect(server.seen).toEqual([
        `POST /v1/items?k=a+b HTTP/1.1\r\ncontent-type: text/plain\r\nx-key:  s e c \r\n${tail}\r\n`,
        `GET /p HTTP/1.1\r\nauthorization: Bearer  tok\t\r\n${tail}content-length: 3\r\n\r\nabc`,
        `HEAD /p HTTP/1.1\r\n${tail}content-length: 3\r\n\r\nabc`,
        `PUT /p HTTP/1.1\r\n${tail}\r\n`,
      ]);
    } finally {
      client.close();
      server.close();
    }
  });

  test("a GET with a body gets the connect timeout too, as a timeout that is not retried", async () => {
    const client = new HttpClient({ userAgent: UA, connectTimeoutMs: 200, timeoutMs: 60_000 });
    const started = Date.now();
    let failure: unknown;
    try {
      // 192.0.2.0/24 is TEST-NET-1: nothing answers.
      await fetchUpstream(client, "http://192.0.2.1:9/search", "GET", new Map(), new TextEncoder().encode("q"), 30_000);
    } catch (error) {
      failure = error;
    } finally {
      client.close();
    }
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(failure).toBeInstanceOf(UpstreamError);
    const error = failure as UpstreamError;
    expect(error.isTimeout()).toBe(true);
    expect(error.isConnect()).toBe(true);
    expect(retryable(error)).toBe(false);
  });
});
