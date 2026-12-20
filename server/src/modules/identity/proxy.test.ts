import { afterAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { Config, type OmzEnv } from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import { forwardHeaders, proxy } from "./proxy.ts";

const servers: { stop(force?: boolean): unknown }[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
});

/// `testing::call`: the status, headers and body (JSON, else text, `null` when empty) of one request.
async function call(
  app: Hono<OmzEnv>,
  method: string,
  uri: string,
  pairs: [string, string][],
  body?: unknown,
): Promise<[number, Headers, unknown]> {
  const h = new Headers(pairs);
  const init: RequestInit = { method, headers: h };
  if (body !== undefined) {
    h.set("content-type", "application/json");
    init.body = JSON.stringify(body);
  }
  const response = await app.request(uri, init);
  const text = await response.text();
  let value: unknown = null;
  if (text !== "") {
    try {
      value = JSON.parse(text);
    } catch {
      value = text;
    }
  }
  return [response.status, response.headers, value];
}

function headers(pairs: [string, string][]): Headers {
  return new Headers(pairs);
}

function get(h: Headers, name: string): string | undefined {
  return h.get(name) ?? undefined;
}

describe("proxy", () => {
  test("requests_pass_through_and_redirects_come_back_unfollowed", async () => {
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method !== "POST" || url.pathname !== "/kc/realms/r/echo") return new Response(null, { status: 404 });
        const seen = (name: string): string | null => req.headers.get(name);
        const echo = {
          host: seen("x-forwarded-host"),
          proto: seen("x-forwarded-proto"),
          authorization: seen("authorization"),
          query: url.search === "" ? null : url.search.slice(1),
          body: await req.text(),
        };
        return new Response(JSON.stringify(echo), {
          status: 302,
          headers: { location: "/kc/next", "content-type": "application/json" },
        });
      },
    });
    servers.push(upstream);
    const config = Config.default();
    config.keycloak = { url: `http://127.0.0.1:${upstream.port}/kc` };
    const state = testState([], { config });
    const app = new Hono<OmzEnv>();
    app.all("/kc/*", proxy(state));
    const [status, h, body] = await call(
      app,
      "POST",
      "/kc/realms/r/echo?a=1&b=2",
      [
        ["host", "work.example.com:7443"],
        ["authorization", "Bearer eyJhbGciOi.x.y"],
      ],
      { k: "v" },
    );
    expect(status).toBe(302);
    expect(h.get("location")).toBe("/kc/next");
    expect(h.get("content-type")).toBe("application/json");
    expect(body).toEqual({
      host: "work.example.com:7443",
      proto: "https",
      authorization: "Bearer eyJhbGciOi.x.y",
      query: "a=1&b=2",
      body: '{"k":"v"}',
    });
    const [missing] = await call(app, "GET", "/kc/realms/r/missing", []);
    expect(missing).toBe(404);
  });

  test("forwarded_headers_name_the_browser_host_and_peer", () => {
    const peer = "203.0.113.7";
    const incoming = headers([
      ["host", "198.51.100.1:7443"],
      ["connection", "keep-alive"],
      ["cookie", "KC_RESTART=x"],
      ["authorization", "Bearer eyJkc"],
      ["x-forwarded-proto", "http"],
    ]);
    const out = forwardHeaders(incoming, peer, undefined);
    expect(get(out, "x-forwarded-host")).toBe("198.51.100.1:7443");
    expect(get(out, "x-forwarded-for")).toBe("203.0.113.7");
    expect(get(out, "x-forwarded-proto")).toBe("https");
    expect(get(out, "cookie")).toBe("KC_RESTART=x");
    expect(get(out, "authorization")).toBe("Bearer eyJkc");
    expect(get(out, "host")).toBeUndefined();
    expect(get(out, "connection")).toBeUndefined();
  });

  test("earlier_proxies_and_http2_authority_are_kept", () => {
    const peer = "127.0.0.1";
    const incoming = headers([["x-forwarded-for", "192.0.2.1"]]);
    let out = forwardHeaders(incoming, peer, "work.example.com");
    expect(get(out, "x-forwarded-for")).toBe("192.0.2.1, 127.0.0.1");
    expect(get(out, "x-forwarded-host")).toBe("work.example.com");
    out = forwardHeaders(incoming, undefined, undefined);
    expect(get(out, "x-forwarded-for")).toBe("192.0.2.1");
    expect(get(out, "x-forwarded-host")).toBeUndefined();
    expect(get(forwardHeaders(new Headers(), undefined, undefined), "x-forwarded-for")).toBeUndefined();
  });

  test("the_servers_own_credentials_stay_here", () => {
    for (const value of ["Bearer omz_s_abc", "Bearer omz_k_abc", "Setup tok"]) {
      const incoming = new Headers();
      incoming.set("authorization", value);
      expect(get(forwardHeaders(incoming, undefined, undefined), "authorization"), value).toBeUndefined();
    }
  });
});
