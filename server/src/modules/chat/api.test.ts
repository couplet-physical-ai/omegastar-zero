import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";

import { HttpClient, OmzError } from "../../core/index.ts";
import { ensureUp, headerOf, isLongPoll, proxyHeaders, retryAfter, starting, upstream } from "./api.ts";
import type { Account } from "./storage.ts";

function code(error: OmzError): string {
  return error.body().error.code;
}

async function answer(status: number, contentType: string): Promise<Response> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("x", { status, headers: { "content-type": contentType } }),
  });
  try {
    const client = new HttpClient();
    const response = await client.fetch(`http://127.0.0.1:${server.port}/`);
    client.close();
    await response.arrayBuffer().catch(() => undefined);
    return new Response("x", { status: response.status, headers: response.headers });
  } finally {
    await server.stop(true);
  }
}

/** A local port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function thrown(run: () => unknown): OmzError {
  try {
    run();
  } catch (error) {
    if (error instanceof OmzError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

describe("api", () => {
  test("proxy_headers_replace_host_and_auth_and_drop_cookies", () => {
    const incoming = new Headers();
    incoming.set("host", "browser.invalid");
    incoming.set("authorization", "Bearer caller");
    incoming.set("cookie", "session=caller");
    incoming.set("connection", "keep-alive");
    incoming.set("te", "trailers");
    incoming.set("content-type", "application/json");
    const account: Account = { zulipUserId: 27n, deliveryEmail: "person@example.test", apiKey: "zulip-key" };

    const headers = proxyHeaders(incoming, "chat.example.test:7444", account);

    expect(headerOf(headers, "host")).toBe("chat.example.test:7444");
    expect(headerOf(headers, "authorization")).toBe("Basic cGVyc29uQGV4YW1wbGUudGVzdDp6dWxpcC1rZXk=");
    expect(headerOf(headers, "content-type")).toBe("application/json");
    expect(headers.has("cookie")).toBe(false);
    expect(headers.has("connection")).toBe(false);
    expect(headers.has("te")).toBe(false);
  });

  test("proxy_headers_leave_authorization_absent_for_server_settings", () => {
    const headers = proxyHeaders(new Headers(), "chat.example.test", null);
    expect(headerOf(headers, "host")).toBe("chat.example.test");
    expect(headers.has("authorization")).toBe(false);
  });

  // Rust's `HeaderValue::from_str` accepts visible ASCII only. Other characters invalidate a host value.
  // Spaces and tabs remain valid.
  test("a host that is no header value is chat_invalid_upstream_header", () => {
    for (const host of ["chät.example.test", "chat\u007f", "chat\nexample"]) {
      const failure = thrown(() => proxyHeaders(new Headers(), host, null));
      expect(code(failure)).toBe("chat_invalid_upstream_header");
      expect(failure.status()).toBe(500);
    }
    expect(headerOf(proxyHeaders(new Headers(), " chat\t", null), "host")).toBe(" chat\t");
  });

  test("only_get_events_requests_use_the_long_poll_timeout", () => {
    expect(isLongPoll("GET", "/api/v1/events")).toBe(true);
    expect(isLongPoll("GET", "/events")).toBe(true);
    expect(isLongPoll("POST", "/api/v1/events")).toBe(false);
    expect(isLongPoll("GET", "/api/v1/messages")).toBe(false);
  });

  test("a_zulip_still_starting_answers_chat_starting", async () => {
    for (const status of [502, 503, 504]) {
      const response = await answer(status, "text/html");
      const failure = thrown(() => ensureUp(response));
      expect(code(failure)).toBe("chat_starting");
      expect(failure.status()).toBe(503);
    }
    for (const [status, kind] of [
      [502, "application/json"],
      [500, "text/html"],
      [200, "text/html"],
    ] as const) {
      const response = ensureUp(await answer(status, kind));
      expect(response.status).toBe(status);
    }
    const port = await closedPort();
    const client = new HttpClient();
    const refused = await client.fetch(`http://127.0.0.1:${port}/`).then(
      () => null,
      (error: unknown) => error,
    );
    expect(code(upstream(refused))).toBe("chat_starting");
    const bad = await new HttpClient().fetch("http://[::1").then(
      () => null,
      (error: unknown) => error,
    );
    expect(code(upstream(bad))).toBe("upstream_error");
  });

  test("every_503_carries_retry_after", () => {
    const busy = retryAfter(starting().toResponse());
    expect(busy.headers.get("retry-after")).toBe("5");
    const other = retryAfter(OmzError.notFound("x").toResponse());
    expect(other.headers.get("retry-after")).toBeNull();
  });
});
