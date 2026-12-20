// Request methods and GET bodies as the real listener takes them.
// A lowercase or unknown method never reaches a module: the listener closes the connection without an answer.
// The body of a GET request is dropped, and the connection goes on with the next request.
// Raw sockets write requests `fetch` would refuse to send.

import net from "node:net";

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { AppState, Config, emptyOpenApi, type ModuleSpec, type OmzEnv, setupAuthenticator, SocketAddr } from "../core/index.ts";
import { type App, Handle, serveOn } from "./listen.ts";
import { router } from "./router.ts";

/** Serves `app` on a free loopback port with the plain listener and runs `work` against its port. */
async function serving(app: App, work: (port: number) => Promise<void>): Promise<void> {
  const handle = new Handle();
  const served = serveOn(SocketAddr.of("127.0.0.1", 0), app, { handle });
  try {
    const addr = await handle.listening();
    await work(addr.port);
  } finally {
    handle.shutdown();
    await served;
  }
}

/** Writes `request` as it is and answers everything the server sent before it closed the connection. */
function rawExchange(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
    socket.write(request);
  });
}

/** The status lines and bodies of the answers in `text`, in order. Every answer here has a `Content-Length`. */
function answers(text: string): { status: number; body: string }[] {
  const out: { status: number; body: string }[] = [];
  let rest = text;
  while (rest !== "") {
    const end = rest.indexOf("\r\n\r\n");
    const head = rest.slice(0, end);
    const length = Number(/^content-length: *(\d+)$/im.exec(head)?.[1] ?? "0");
    out.push({ status: Number(head.split(" ")[1]), body: rest.slice(end + 4, end + 4 + length) });
    rest = rest.slice(end + 4 + length);
  }
  return out;
}

/** A module that answers each request's method and body, and the requests it saw. */
function probe(): { spec: ModuleSpec; seen: string[] } {
  const seen: string[] = [];
  const routes = (): Hono<OmzEnv> =>
    new Hono<OmzEnv>().all("/api/v1/probe/body", async (c) => {
      const body = await c.req.text();
      seen.push(c.req.method);
      return c.json({ method: c.req.method, body });
    });
  return {
    spec: { id: "probe", name: "Probe", defaultEnabled: true, migrations: null, routes, openapi: emptyOpenApi },
    seen,
  };
}

function routed(spec: ModuleSpec): Hono<OmzEnv> {
  return router(new AppState(Config.default(), [spec], setupAuthenticator));
}

/** A request to the probe with no body. */
function plain(method: string): string {
  return `${method} /api/v1/probe/body HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`;
}

/** A request to the probe with `framing` header lines and `body` as written. */
function sent(method: string, framing: string, body: string): string {
  return `${method} /api/v1/probe/body HTTP/1.1\r\nHost: x\r\n${framing}\r\n\r\n${body}`;
}

describe("request methods", () => {
  test("a lowercase or unknown method is refused before it reaches a module", async () => {
    const { spec, seen } = probe();
    await serving(routed(spec), async (port) => {
      const [ok] = answers(await rawExchange(port, plain("GET")));
      expect(ok?.status).toBe(200);
      expect(seen).toEqual(["GET"]);
      for (const method of ["get", "Get", "post", "FOO"]) {
        // The connection closes without a status line.
        expect([method, await rawExchange(port, plain(method))]).toEqual([method, ""]);
      }
      expect(seen).toEqual(["GET"]);
    });
  });

  test("the body of a GET request is dropped and the next request on the connection is answered", async () => {
    const { spec, seen } = probe();
    await serving(routed(spec), async (port) => {
      const next = plain("GET");
      for (const [framing, body] of [
        ["Content-Length: 5", "hello"],
        ["Transfer-Encoding: chunked", "5\r\nhello\r\n0\r\n\r\n"],
      ] as const) {
        const read = answers(await rawExchange(port, sent("GET", framing, body) + next));
        expect(read.map((one) => [one.status, JSON.parse(one.body)])).toEqual([
          [200, { method: "GET", body: "" }],
          [200, { method: "GET", body: "" }],
        ]);
      }
      // The same body on a POST reaches the module.
      const posted = answers(await rawExchange(port, sent("POST", "Content-Length: 5\r\nConnection: close", "hello")));
      expect(posted.map((one) => [one.status, JSON.parse(one.body)])).toEqual([[200, { method: "POST", body: "hello" }]]);
      expect(seen).toEqual(["GET", "GET", "GET", "GET", "POST"]);
    });
  });
});
