// A client that leaves aborts its request's signal. A handler that passed that signal on to `HttpClient` sees
// an `AbortError`, which is no refused connection and no timeout. axum dropped the handler future then, so v0.2.5
// answered nobody and logged nothing. Refused connections and timeouts keep v0.2.5's 503 `service_starting`.

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import http from "node:http";
import net from "node:net";

import { Hono } from "hono";

import { isCallerAbort, isConnectOrTimeout, markConnectError, OmzError } from "./error.ts";
import { onError } from "./hono.ts";
import type { OmzEnv } from "./hono.ts";
import { HttpClient } from "./http.ts";
import { reloadLevel } from "./log.ts";

const savedFilter = process.env["RUST_LOG"];
beforeAll(() => {
  process.env["RUST_LOG"] = "info";
  reloadLevel();
});
afterAll(() => {
  if (savedFilter === undefined) delete process.env["RUST_LOG"];
  else process.env["RUST_LOG"] = savedFilter;
  reloadLevel();
});

/** What the server writes to stderr (its log) while `run` runs. */
async function logged(run: () => Promise<void>): Promise<string> {
  let text = "";
  const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    text += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
    return true;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return text;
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

async function failure(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** A service that takes each request and never answers; `arrived` resolves on the first one. */
function hanging(): { server: ReturnType<typeof Bun.serve>; arrived: Promise<void> } {
  const arrived = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch() {
      arrived.resolve();
      return new Promise<Response>(() => {});
    },
  });
  return { server, arrived: arrived.promise };
}

/** One node:http exchange with `signal`; resolves with its error. */
function nodeRequest(port: number, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve) => {
    const request = http.request(`http://127.0.0.1:${port}/`, { signal });
    request.on("error", resolve);
    request.end();
  });
}

describe("connect or timeout", () => {
  test("a refused port is a connect failure: 503 service_starting", async () => {
    const port = await closedPort();
    const error = await failure(() => new HttpClient().fetch(`http://127.0.0.1:${port}/`));
    expect(isConnectOrTimeout(error)).toBe(true);
    expect(isCallerAbort(error)).toBe(false);
    expect(OmzError.upstream("x", error).status()).toBe(503);
    expect(OmzError.upstream("x", error).body().error.code).toBe("service_starting");
  });

  test("a total timeout is a timeout: 503 service_starting", async () => {
    const service = hanging();
    try {
      const error = await failure(() => new HttpClient({}).fetch(`http://127.0.0.1:${service.server.port}/`, { timeoutMs: 100 }));
      expect((error as Error).name).toBe("TimeoutError");
      expect(isConnectOrTimeout(error)).toBe(true);
      expect(isCallerAbort(error)).toBe(false);
      expect(OmzError.upstream("x", error).body().error.code).toBe("service_starting");
    } finally {
      await service.server.stop(true);
    }
  });

  test("an abort by the caller's own signal is neither: no 503", async () => {
    const service = hanging();
    try {
      const caller = new AbortController();
      const pending = failure(() => new HttpClient().fetch(`http://127.0.0.1:${service.server.port}/`, { signal: caller.signal }));
      await service.arrived;
      caller.abort();
      const error = await pending;
      expect((error as Error).name).toBe("AbortError");
      expect(isConnectOrTimeout(error)).toBe(false);
      expect(isCallerAbort(error)).toBe(true);
      expect(isCallerAbort(error, caller.signal)).toBe(true);
      expect(OmzError.upstream("x", error).status()).not.toBe(503);
      expect(OmzError.upstream("x", error).body().error.code).toBe("upstream_error");
    } finally {
      await service.server.stop(true);
    }
  });

  test("node:http's AbortError counts through its cause: a timeout yes, the caller's abort no", async () => {
    const service = hanging();
    try {
      const timedOut = await nodeRequest(service.server.port ?? 0, AbortSignal.timeout(100));
      expect([(timedOut as Error).name, ((timedOut as Error).cause as Error).name]).toEqual(["AbortError", "TimeoutError"]);
      expect(isConnectOrTimeout(timedOut)).toBe(true);
      expect(isCallerAbort(timedOut)).toBe(false);
      const caller = new AbortController();
      const pending = nodeRequest(service.server.port ?? 0, caller.signal);
      caller.abort();
      const left = await pending;
      expect((left as Error).name).toBe("AbortError");
      expect(isConnectOrTimeout(left)).toBe(false);
      expect(isCallerAbort(left)).toBe(true);
    } finally {
      await service.server.stop(true);
    }
  });

  test("an AbortError is a connect failure only when its cause is one", () => {
    // Bun aborts an inbound request's signal with this when its client leaves.
    const closed = new DOMException("The connection was closed.", "AbortError");
    expect(isConnectOrTimeout(closed)).toBe(false);
    expect(isCallerAbort(closed)).toBe(true);
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const wrapped = new Error("The operation was aborted.", { cause: refused });
    wrapped.name = "AbortError";
    expect(isConnectOrTimeout(wrapped)).toBe(true);
    expect(isCallerAbort(wrapped)).toBe(false);
    const marked = new Error("The operation was aborted.", { cause: markConnectError(new Error("tunnel refused")) });
    marked.name = "AbortError";
    expect(isConnectOrTimeout(marked)).toBe(true);
    // Any failure once the caller's own signal aborted: the caller is gone.
    const gone = new AbortController();
    gone.abort();
    expect(isCallerAbort(refused, gone.signal)).toBe(true);
    expect(isCallerAbort(refused, new AbortController().signal)).toBe(false);
    expect(isCallerAbort(undefined)).toBe(false);
  });
});

/** A module route that passes its request's signal on to `HttpClient` and wraps failures as core says. */
function app(target: string): Hono<OmzEnv> {
  const routes = new Hono<OmzEnv>();
  routes.get("/api/v1/x", async (c) => {
    try {
      return await new HttpClient().fetch(target, { signal: c.req.raw.signal });
    } catch (error) {
      throw OmzError.upstream("x", error);
    }
  });
  routes.onError(onError);
  return routes;
}

describe("a route that passes its request's signal to HttpClient", () => {
  test("a client that leaves: nothing logged, no 503", async () => {
    const service = hanging();
    try {
      const client = new AbortController();
      let answered: unknown;
      const log = await logged(async () => {
        const pending = Promise.resolve(
          app(`http://127.0.0.1:${service.server.port}/`).request(new Request("http://localhost/api/v1/x", { signal: client.signal })),
        ).catch((error: unknown) => error);
        await service.arrived;
        client.abort();
        answered = await pending;
      });
      expect(log).not.toContain("request failed");
      if (answered instanceof Response) expect(answered.status).not.toBe(503);
    } finally {
      await service.server.stop(true);
    }
  });

  test("a refused connection still answers 503 service_starting and logs it", async () => {
    const port = await closedPort();
    let response = new Response(null);
    const log = await logged(async () => {
      response = await app(`http://127.0.0.1:${port}/`).request("/api/v1/x");
    });
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("service_starting");
    expect(log).toContain("request failed");
  });
});
