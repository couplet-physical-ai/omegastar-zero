import { describe, expect, test } from "bun:test";

import { OmzClient, OmzError, omz, withQuery } from "../src/index";

type Seen = { method: string; url: string; headers: Record<string, string>; body: unknown };

function fake(answer: (seen: Seen) => Response) {
  const calls: Seen[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const seen: Seen = {
      method: init.method ?? "GET",
      url,
      headers: init.headers as Record<string, string>,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    calls.push(seen);
    return answer(seen);
  }) as unknown as typeof fetch;
  return { calls, client: new OmzClient({ url: "http://127.0.0.1:7480/", token: "omz_k_module", fetch: fetcher }) };
}

describe("OmzClient", () => {
  test("calls each operation as the module", async () => {
    const { calls, client } = fake(() => Response.json({ ok: true }));
    await client.people.get("p 1");
    await client.people.list({ q: "ada", active: true, limit: 5, cursor: undefined });
    await client.notify.send({ to: ["p1"], title: "Hi", url: "/p/hello" });
    await client.chat.send({ to: { type: "channel", name: "general" }, topic: "t", content: "c" });
    await client.connections.request("my-erp", "read", "sync invoices");
    await client.connections.proxy("my erp", { method: "GET", path: "/v1/invoices" });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET http://127.0.0.1:7480/api/v1/people/p%201",
      "GET http://127.0.0.1:7480/api/v1/people?q=ada&active=true&limit=5",
      "POST http://127.0.0.1:7480/api/v1/notify/send",
      "POST http://127.0.0.1:7480/api/v1/chat-send",
      "POST http://127.0.0.1:7480/api/v1/connections/requests",
      "POST http://127.0.0.1:7480/api/v1/connections/my%20erp/proxy-call",
    ]);
    expect(calls[0]?.headers).toEqual({ authorization: "Bearer omz_k_module", accept: "application/json" });
    expect(calls[2]?.headers["content-type"]).toBe("application/json");
    expect(calls[2]?.body).toEqual({ to: ["p1"], title: "Hi", url: "/p/hello" });
    expect(calls[4]?.body).toEqual({ connection_slug: "my-erp", level: "read", reason: "sync invoices" });
  });

  test("errors carry the server's code, message and hint", async () => {
    const { client } = fake(() => Response.json({ error: { code: "forbidden", message: "needs people:read", hint: "ask" } }, { status: 403 }));
    const error = await client.request("GET", "/api/v1/people").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OmzError);
    expect(error).toMatchObject({ status: 403, code: "forbidden", message: "needs people:read", hint: "ask" });
    const plain = fake(() => new Response("bad gateway", { status: 502 })).client;
    expect(await plain.request("GET", "/x").catch((e: unknown) => e)).toMatchObject({ status: 502, code: "http_error", message: "HTTP 502", hint: "" });
  });

  test("a chat post the chat server refused throws, and a sent one answers as before", async () => {
    const refused = fake(() => Response.json({ status: 400, body: { result: "error", msg: "Stream 'nope' does not exist" } }));
    const error = await refused.client.chat
      .send({ to: { type: "channel", name: "nope" }, topic: "t", content: "c" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OmzError);
    expect(error).toMatchObject({ status: 400, code: "chat_refused", message: "Stream 'nope' does not exist" });
    const sent = fake(() => Response.json({ status: 200, body: { result: "success", id: 42 } }));
    expect(await sent.client.chat.send({ to: { type: "channel", name: "general" }, topic: "t", content: "c" })).toEqual({
      status: 200,
      body: { result: "success", id: 42 },
    });
  });

  test("answers are JSON, text, or null when empty", async () => {
    expect(await fake(() => new Response("")).client.request("DELETE", "/x")).toBeNull();
    expect(await fake(() => new Response("plain")).client.request("GET", "/x")).toBe("plain");
  });

  test("the environment gives the URL and token", () => {
    const before = { url: process.env.OMZ_URL, token: process.env.OMZ_MODULE_TOKEN };
    try {
      delete process.env.OMZ_URL;
      expect(() => new OmzClient({ token: "t" })).toThrow("OMZ_URL and OMZ_MODULE_TOKEN");
      process.env.OMZ_URL = "http://127.0.0.1:7480";
      process.env.OMZ_MODULE_TOKEN = "omz_k_env";
      expect(omz().url).toBe("http://127.0.0.1:7480");
      expect(omz()).toBe(omz());
    } finally {
      for (const [key, value] of [["OMZ_URL", before.url], ["OMZ_MODULE_TOKEN", before.token]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("withQuery skips empty values and keeps an existing query", () => {
    expect(withQuery("/a", { x: 1, y: null, z: undefined, w: false })).toBe("/a?x=1&w=false");
    expect(withQuery("/a?b=1", { c: "d e" })).toBe("/a?b=1&c=d+e");
    expect(withQuery("/a", {})).toBe("/a");
    expect(withQuery("/a")).toBe("/a");
  });
});
