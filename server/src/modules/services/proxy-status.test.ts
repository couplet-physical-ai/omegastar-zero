// What the client gets when a service answers with a status a Fetch `Response` cannot carry (600 to 999),
// and when it answers 205 with a body.
// The service is a raw TCP server, as in `proxy.test.ts`, so it can write any status.

import { afterAll, describe, expect, test } from "bun:test";
import { connect, createServer, type Server as NetServer } from "node:net";

import { Hono } from "hono";

import { type OmzEnv, SocketAddr } from "../../core/index.ts";
import { ProxyError, send } from "./proxy.ts";

const servers: { stop(): unknown }[] = [];
afterAll(() => {
  for (const server of servers) server.stop();
});

/** A service on raw TCP that writes `answer` once the request head arrives, then closes. */
async function rawService(answer: string): Promise<number> {
  const server: NetServer = createServer((socket) => {
    let got = "";
    socket.on("data", (chunk: Buffer) => {
      got += chunk.toString("latin1");
      if (got.includes("\r\n\r\n")) socket.end(answer);
    });
    socket.on("error", () => {});
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  servers.push({ stop: () => server.close() });
  return (server.address() as { port: number }).port;
}

/** The proxy's exchange with the service at `port`, as a Hono app. */
function proxyApp(port: number): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  const addr = SocketAddr.of("127.0.0.1", port);
  app.all("*", async (c) => {
    const url = new URL(c.req.url);
    try {
      return await send(c, addr, url.pathname + url.search, "tok");
    } catch (error) {
      if (error instanceof ProxyError) return error.intoResponse();
      throw error;
    }
  });
  return app;
}

/** What a raw client reads from the proxy behind `Bun.serve` for `GET /x`, once the connection closes. */
async function overTheWire(port: number): Promise<string> {
  const app = proxyApp(port);
  const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request, server) => app.fetch(request, { server }) });
  servers.push({ stop: () => proxy.stop(true) });
  const socket = connect(proxy.port ?? 0, "127.0.0.1");
  const chunks: string[] = [];
  const closed = Promise.withResolvers<void>();
  socket.on("data", (chunk: Buffer) => chunks.push(chunk.toString("latin1")));
  socket.on("error", () => {});
  socket.on("close", () => closed.resolve());
  socket.write("GET /x HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n");
  await closed.promise;
  return chunks.join("");
}

describe("proxy statuses", () => {
  test("a service status from 600 to 999 reaches the client as 502 service_unreachable", async () => {
    for (const status of [600, 777, 999]) {
      const port = await rawService(`HTTP/1.1 ${status} Odd\r\ncontent-length: 2\r\n\r\nok`);
      const response = await proxyApp(port).request("/x");
      const text = await response.text();
      const code = response.status === 502 ? (JSON.parse(text) as { error: { code: string } }).error.code : text;
      expect([status, response.status, code]).toEqual([status, 502, "service_unreachable"]);
    }
  });

  test("a 205 from the service reaches the client as 205 without its body", async () => {
    const answer = "HTTP/1.1 205 Reset Content\r\ncontent-length: 5\r\n\r\nhello";
    const response = await proxyApp(await rawService(answer)).request("/x");
    expect(response.status).toBe(205);
    expect(await response.text()).toBe("");
    // On the wire: the status line, then a head and no body bytes.
    const text = await overTheWire(await rawService(answer));
    expect(text.startsWith("HTTP/1.1 205 ")).toBe(true);
    expect(text.slice(text.indexOf("\r\n\r\n") + 4)).toBe("");
    expect(text.includes("hello")).toBe(false);
  });

  test("a 200 with the same body reaches the client whole", async () => {
    const response = await proxyApp(await rawService("HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nhello")).request("/x");
    expect([response.status, await response.text()]).toEqual([200, "hello"]);
  });
});
