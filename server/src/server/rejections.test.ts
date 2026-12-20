import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { type OmzEnv, untypedBody } from "../core/index.ts";
import { compose, routeTree } from "./compose.ts";

import { asError, jsonRejections, RETRY_SECONDS, uriPath, uriQuery } from "./rejections.ts";

const REJECTED = "Failed to deserialize the JSON body into the target type: name: required";
const PLAIN = "text/plain; charset=utf-8";

/// A known-size text answer, as axum sent for `String` and `&str` bodies.
/// Core rejections also return known-size text answers.
function answer(status: number, kind: string, text = REJECTED): Response {
  return new Response(text, {
    status,
    headers: { "content-type": kind, "content-length": String(Buffer.byteLength(text)) },
  });
}

function app(): Hono {
  return new Hono()
    .use("*", jsonRejections)
    .get("/api/plain", () => answer(422, PLAIN))
    .get("/other/plain", () => answer(422, PLAIN))
    .get("/api/html", () => answer(422, "text/html"))
    .get("/api/server", () => answer(500, PLAIN))
    .get("/api/busy", () => new Response(null, { status: 503 }))
    .get("/other/busy", () => new Response(null, { status: 503 }))
    .get("/api/ok", (c) => c.text("fine"))
    .get("/api/long", () => answer(400, PLAIN, `${REJECTED}${"x".repeat(5000)}`))
    .get("/api/streamed", () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(REJECTED.slice(0, 10)));
          controller.enqueue(new TextEncoder().encode(REJECTED.slice(10)));
          controller.close();
        },
      });
      return new Response(body, { status: 422, headers: { "content-type": PLAIN } });
    })
    .get("/api/long-stream", () => {
      const chunk = new TextEncoder().encode(`${REJECTED}${"y".repeat(3000)}`);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk);
          controller.enqueue(chunk);
          controller.close();
        },
      });
      return new Response(body, { status: 422, headers: { "content-type": PLAIN } });
    });
}

async function call(uri: string): Promise<[number, string | null, string]> {
  const response = await app().request(uri);
  return [response.status, response.headers.get("retry-after"), await response.text()];
}

describe("rejections", () => {
  test("a small answer outside /api without a content type reaches the client without one", async () => {
    const mcp = new Hono<OmzEnv>();
    mcp.use(jsonRejections);
    const text = new TextEncoder().encode("Method Not Allowed");
    mcp.get("/mcp", () => new Response(untypedBody(text), { status: 405, headers: { "content-length": "18" } }));
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => mcp.fetch(request) });
    try {
      const got = await fetch(`http://127.0.0.1:${server.port}/mcp`);
      expect([got.status, got.headers.get("content-type"), await got.text()]).toEqual([405, null, "Method Not Allowed"]);
    } finally {
      server.stop(true);
    }
  });

  test("only plain text client errors under /api/ become JSON", async () => {
    const [status, , body] = await call("/api/plain");
    expect(status).toBe(422);
    expect(body.startsWith('{"error":{"code":"invalid_body"')).toBe(true);
    for (const uri of ["/other/plain", "/api/html", "/api/server"]) {
      expect((await call(uri))[2]).toBe(REJECTED);
    }
  });

  test("the JSON error keeps the status and says application/json", async () => {
    const response = await app().request("/api/plain");
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({
      error: { code: "invalid_body", message: REJECTED, hint: "Check the request against the API reference." },
    });
  });

  test("api 503s carry retry-after", async () => {
    expect((await call("/api/busy"))[1]).toBe(String(RETRY_SECONDS));
    expect((await call("/api/busy"))[1]).toBe("5");
    expect((await call("/other/busy"))[1]).toBeNull();
    expect(await call("/api/ok")).toEqual([200, null, "fine"]);
  });

  test("answers longer than a rejection pass unchanged", async () => {
    const long = await call("/api/long");
    expect(long[0]).toBe(400);
    expect(long[2]).toBe(`${REJECTED}${"x".repeat(5000)}`);
    const stream = await call("/api/long-stream");
    expect(stream[2]).toBe(`${REJECTED}${"y".repeat(3000)}`.repeat(2));
    // A stream has no size known up front: axum never buffered one, so even a rejection text passes as is.
    const short = await call("/api/streamed");
    expect(short[2]).toBe(REJECTED);
  });

  test("rejections get a code for their status", () => {
    const text = "Failed to buffer the request body: length limit exceeded";
    for (const [status, code] of [
      [413, "body_too_large"],
      [422, "invalid_body"],
      [415, "unsupported_media_type"],
      [400, "bad_request"],
    ] as const) {
      const body = asError(status, text);
      expect(body?.error.code).toBe(code);
      expect(body?.error.message).toBe(text);
    }
    expect(asError(500, text)).toBeNull();
    expect(asError(400, "upstream says no")).toBeNull();
  });

  test("every rejection prefix is recognised", () => {
    for (const text of [
      "Failed to deserialize the JSON body into the target type: x",
      "Failed to parse the request body as JSON: x",
      "Expected request with `Content-Type: application/json`",
      "Failed to deserialize query string: x",
      "Failed to deserialize path parameters: x",
      "Invalid URL: x",
      "Wrong number of path arguments for `Path`. Expected 1 but got 2",
      "Failed to buffer the request body: x",
      "Error parsing `multipart/form-data` request",
      "Invalid `boundary` for `multipart/form-data` request",
    ]) {
      expect(asError(400, text)?.error.code).toBe("bad_request");
    }
  });

  test("the request path and query are read as sent", () => {
    expect(uriPath("http://localhost/api/x%2Fy?a=1#f")).toBe("/api/x%2Fy");
    expect(uriPath("http://localhost")).toBe("/");
    expect(uriPath("https://h:7443/")).toBe("/");
    expect(uriQuery("http://localhost/a?b=1&c#d")).toBe("b=1&c");
    expect(uriQuery("http://localhost/a")).toBeUndefined();
  });
});

// A streamed text/plain answer under /api/ reaches the client before its end: axum skipped bodies without an exact
// size hint, and only a client error can be rewritten.
for (const [name, layers, status] of [
  ["no layers", [], 200],
  ["jsonRejections", [jsonRejections], 200],
  ["jsonRejections, a 404", [jsonRejections], 404],
] as const) {
  test(`streamed text/plain answer arrives before its end (${name})`, async () => {
    const seen = { cancelled: false };
    const streaming = new Hono<OmzEnv>().get("/api/v1/stream", () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("hello"));
        },
        cancel() {
          seen.cancelled = true;
        },
      });
      return new Response(body, { status, headers: { "content-type": "text/plain" } });
    });
    const composed = compose(routeTree([{ app: streaming, gate: undefined }]), () => new Response(null, { status: 404 }), [...layers]);
    const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (r) => composed.fetch(r) });
    try {
      const client = new AbortController();
      const response = await Promise.race([
        fetch(`http://127.0.0.1:${server.port}/api/v1/stream`, { signal: client.signal }),
        Bun.sleep(2000).then(() => null),
      ]);
      expect(response).not.toBeNull();
      const reader = (response as Response).body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("hello");
      client.abort();
      await reader.cancel().catch(() => {});
      for (let i = 0; i < 20 && !seen.cancelled; i++) await Bun.sleep(100);
      expect(seen.cancelled).toBe(true);
    } finally {
      await server.stop(true);
    }
  }, 10_000);
}
