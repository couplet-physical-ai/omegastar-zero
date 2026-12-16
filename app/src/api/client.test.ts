import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, api, setSetupToken, useTransport, withQuery } from "./client";
import { sseParser } from "./sse";
import { type RawResponse, type Transport, fromBase64, toBase64, webTransport } from "./transport";

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes?: Uint8Array) => new TextDecoder().decode(bytes);

interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: Uint8Array;
}

function fake(response: RawResponse): { transport: Transport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: Transport = {
    request: async (method, path, headers, body) => {
      calls.push({ method, path, headers, body });
      return response;
    },
    stream: () => () => undefined,
    url: (path) => `https://server.test${path}`,
  };
  return { transport, calls };
}

const ok = (body: unknown): RawResponse => ({
  status: 200,
  contentType: "application/json",
  body: encode(JSON.stringify(body)),
});

afterEach(() => {
  useTransport(webTransport);
  setSetupToken(null);
});

describe("withQuery", () => {
  it.each([
    ["/a", undefined, "/a"],
    ["/a", {}, "/a"],
    ["/a", { q: "x y", limit: 5 }, "/a?q=x+y&limit=5"],
    ["/a", { q: undefined, n: null, b: false }, "/a?b=false"],
    ["/a?x=1", { y: 2 }, "/a?x=1&y=2"],
  ])("%s + %j = %s", (path, query, expected) => {
    expect(withQuery(path, query)).toBe(expected);
  });
});

describe("api", () => {
  it("sends JSON bodies and parses JSON answers", async () => {
    const { transport, calls } = fake(ok({ id: 7 }));
    useTransport(transport);
    const result = await api.post<{ id: number }>("/api/keys", { name: "cli" });
    expect(result).toEqual({ id: 7 });
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(decode(calls[0]?.body))).toEqual({ name: "cli" });
  });

  it("puts the query on GET and sends no body", async () => {
    const { transport, calls } = fake(ok([]));
    useTransport(transport);
    await api.get("/api/v1/people", { q: "ada" });
    expect(calls[0]).toMatchObject({ method: "GET", path: "/api/v1/people?q=ada", body: undefined });
  });

  it.each([
    ["put", "PUT"],
    ["patch", "PATCH"],
  ] as const)("%s uses %s", async (name, method) => {
    const { transport, calls } = fake(ok({}));
    useTransport(transport);
    await api[name]("/x", { a: 1 });
    expect(calls[0]?.method).toBe(method);
  });

  it("returns undefined for an empty success", async () => {
    const { transport, calls } = fake({ status: 204, contentType: "", body: new Uint8Array() });
    useTransport(transport);
    expect(await api.del("/api/keys/1")).toBeUndefined();
    expect(calls[0]?.method).toBe("DELETE");
  });

  it("throws ApiError with the server's error body", async () => {
    const { transport } = fake({
      status: 404,
      contentType: "application/json",
      body: encode(JSON.stringify({ error: { code: "not_found", message: "person not found", hint: "Check the id." } })),
    });
    useTransport(transport);
    const error = await api.get("/api/v1/people/1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, code: "not_found", message: "person not found", hint: "Check the id.", fields: {} });
  });

  it("keeps the messages of the fields that failed validation", async () => {
    const fields = { due_date: "Due date cannot be before the bill date.", "lines.0.qty": "Enter a quantity.", odd: 3 };
    const { transport } = fake({
      status: 422,
      contentType: "application/json",
      body: encode(JSON.stringify({ error: { code: "erp_invalid", message: "Due date cannot be before the bill date.", fields } })),
    });
    useTransport(transport);
    const error = await api.post("/api/v1/erp/bills", {}).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "erp_invalid",
      fields: { due_date: "Due date cannot be before the bill date.", "lines.0.qty": "Enter a quantity." },
    });
    expect((error as ApiError).fields).not.toHaveProperty("odd");
    const listed = fake({ status: 422, contentType: "application/json", body: encode(JSON.stringify({ error: { code: "x", fields: ["a"] } })) });
    useTransport(listed.transport);
    await expect(api.get("/x")).rejects.toMatchObject({ fields: {} });
  });

  it("names non-JSON failures by status", async () => {
    const { transport } = fake({ status: 502, contentType: "text/plain", body: encode("bad gateway") });
    useTransport(transport);
    await expect(api.get("/x")).rejects.toMatchObject({ status: 502, code: "http_502", message: "bad gateway" });
  });

  it("turns transport failures into network_error", async () => {
    useTransport({
      request: () => Promise.reject(new Error("offline")),
      stream: () => () => undefined,
      url: (path) => path,
    });
    await expect(api.get("/x")).rejects.toMatchObject({ status: 0, code: "network_error", message: "offline" });
  });

  it("adds the setup token only to setup requests", async () => {
    const { transport, calls } = fake(ok({}));
    useTransport(transport);
    setSetupToken("tok");
    await api.get("/api/setup/state");
    await api.get("/api/me");
    expect(calls[0]?.headers.Authorization).toBe("Setup tok");
    expect(calls[1]?.headers.Authorization).toBeUndefined();
  });

  it("uploads multipart form data under the given field", async () => {
    const { transport, calls } = fake(ok({}));
    useTransport(transport);
    await api.upload("/api/v1/people/1/photo", new Blob(["png-bytes"], { type: "image/png" }), "photo");
    const contentType = calls[0]?.headers["Content-Type"] ?? "";
    expect(contentType).toMatch(/^multipart\/form-data; boundary=/);
    const body = decode(calls[0]?.body);
    expect(body).toContain('name="photo"');
    expect(body).toContain("png-bytes");
  });

  it("hands out plain URLs for files on the web and fetched ones where the transport needs it", async () => {
    expect(api.needsBlobUrl()).toBe(false);
    expect(await api.blobUrl("/api/v1/people/1/photo")).toBe("/api/v1/people/1/photo");
    useTransport({ ...fake(ok({})).transport, blobUrl: async (path) => `blob:${path}` });
    expect(api.needsBlobUrl()).toBe(true);
    expect(await api.blobUrl("/p.png")).toBe("blob:/p.png");
  });

  it("builds absolute URLs through the transport", () => {
    useTransport(fake(ok({})).transport);
    expect(api.url("/vault/")).toBe("https://server.test/vault/");
  });
});

describe("api.events", () => {
  it("parses JSON events, reconnects after a drop, and stops on cancel", () => {
    vi.useFakeTimers();
    const ends: Array<(error?: unknown) => void> = [];
    const texts: Array<(text: string) => void> = [];
    const stopped: number[] = [];
    useTransport({
      request: () => Promise.reject(new Error("unused")),
      stream: (_path, _headers, onText, onEnd) => {
        texts.push(onText);
        ends.push(onEnd);
        const n = ends.length;
        return () => stopped.push(n);
      },
      url: (path) => path,
    });
    const seen: unknown[] = [];
    const stop = api.events("/api/setup/events", (data) => seen.push(data));
    texts[0]?.('data: {"done":false}\n\ndata: plain\n\n');
    expect(seen).toEqual([{ done: false }, "plain"]);
    ends[0]?.(new Error("dropped"));
    vi.advanceTimersByTime(2000);
    expect(ends).toHaveLength(2);
    stop();
    expect(stopped).toEqual([2]);
    ends[1]?.();
    vi.advanceTimersByTime(5000);
    expect(ends).toHaveLength(2);
    vi.useRealTimers();
  });
});

describe("sseParser", () => {
  it("joins multi-line data, ignores comments and survives split chunks", () => {
    const seen: string[] = [];
    const feed = sseParser((data) => seen.push(data));
    feed(": keepalive\n\nevent: state\ndata: {\"a\"");
    feed(":1}\r\n\r\ndata: one\ndata:two\n");
    expect(seen).toEqual(['{"a":1}']);
    feed("\n");
    expect(seen).toEqual(['{"a":1}', "one\ntwo"]);
  });
});

describe("base64", () => {
  it("round-trips every byte value", () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
    expect(toBase64(encode("hi"))).toBe("aGk=");
  });
});
