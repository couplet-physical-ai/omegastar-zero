import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";

import {
  ByteBuf,
  FetchError,
  type HeaderMap,
  MAX_IMAGE_BYTES,
  MAX_PAGE_BYTES,
  MAX_PROBE_BYTES,
  type Policy,
  USER_AGENT,
  Want,
  cut,
  fetch,
  gate,
  image,
  imageTypeOk,
  page,
  requestHeaders,
  take,
  validated,
} from "./fetch.ts";

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const header = (headers: HeaderMap, name: string): string | undefined => headers.find(([n]) => n === name)?.[1];

// The error a refused fetch throws.
async function refusal(p: Promise<unknown>): Promise<FetchError> {
  try {
    await p;
  } catch (error) {
    if (error instanceof FetchError) return error;
    throw error;
  }
  throw new Error("the fetch succeeded");
}

const typed = (mime: string): HeaderMap => [["content-type", mime]];
const at = (ip: string): { ip: string; port: number } => ({ ip, port: 443 });
const onSite = (path: string): string => `http://site.example.com${path}`;

function gateError(headers: HeaderMap, length: number | null, want: Want): string | null {
  try {
    gate(headers, length, want);
    return null;
  } catch (error) {
    if (error instanceof FetchError) return error.kind;
    throw error;
  }
}

/** A PNG signature and IHDR (1 x 1): what the image sniffer reads as a PNG. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0,
  0, 0, 0, 0, 0,
]);

describe("unfurl fetch", () => {
  test("bodies stop past the cap not at it", () => {
    expect(take(new ByteBuf(), new Uint8Array(MAX_PAGE_BYTES).fill(0x61), Want.PAGE)).toBeNull();
    const body = new ByteBuf();
    const cutBody = take(body, new Uint8Array(MAX_PAGE_BYTES + 1).fill(0x61), Want.PAGE);
    expect(cutBody?.ok).toBe(true);
    if (cutBody?.ok === true) expect([cutBody.body.length, cutBody.truncated]).toEqual([MAX_PAGE_BYTES, true]);
    expect(take(new ByteBuf(bytes("<head>")), bytes("<title>"), Want.PAGE)).toBeNull();
    const ended = take(new ByteBuf(bytes("<title>x")), bytes("</head>"), Want.PAGE);
    expect(ended?.ok === true && ended.truncated).toBe(true);
  });

  test("requests ask for plain html", () => {
    const headers = requestHeaders(Want.PAGE);
    expect(header(headers, "accept-encoding")).toBe("identity");
    expect(header(headers, "accept")?.startsWith("text/html")).toBe(true);
    expect(header(headers, "connection")).toBe("close");
    expect(header(headers, "accept-language")).toBe("en-US,en;q=0.8");
  });

  test("images ask for raster types and are never cut", () => {
    const headers = requestHeaders(Want.IMAGE);
    expect(header(headers, "accept")?.startsWith("image/avif")).toBe(true);
    const body = new ByteBuf();
    expect(take(body, new Uint8Array(MAX_IMAGE_BYTES), Want.IMAGE)).toBeNull();
    const over = take(body, new Uint8Array([0]), Want.IMAGE);
    expect(over?.ok === false && over.error.kind).toBe("TooLarge");
    const probe = new ByteBuf();
    const cutProbe = take(probe, new Uint8Array(MAX_PROBE_BYTES + 1), Want.PROBE);
    expect(cutProbe?.ok === true && [cutProbe.body.length, cutProbe.truncated]).toEqual([MAX_PROBE_BYTES, true]);
    expect(take(new ByteBuf(bytes("x")), bytes("</head>"), Want.PROBE)).toBeNull();
    const imageCut = cut(new Uint8Array([1]), Want.IMAGE, new FetchError("Timeout"));
    expect(imageCut.ok === false && imageCut.error.kind).toBe("Timeout");
    const probeCut = cut(new Uint8Array([1]), Want.PROBE, new FetchError("Timeout"));
    expect(probeCut.ok === true && [[...probeCut.body], probeCut.truncated]).toEqual([[1], true]);
    const empty = cut(new Uint8Array(0), Want.PROBE, new FetchError("Protocol"));
    expect(empty.ok === false && empty.error.kind).toBe("Protocol");
  });

  test("the gate checks type and declared length per want", () => {
    expect(gateError(typed("text/html"), null, Want.PAGE)).toBeNull();
    expect(gateError(typed("image/png"), null, Want.PAGE)).toBe("ContentType");
    expect(gateError(typed("image/png"), null, Want.IMAGE)).toBeNull();
    expect(gateError(typed("text/html"), null, Want.IMAGE)).toBe("ContentType");
    const big = MAX_IMAGE_BYTES + 1;
    expect(gateError(typed("image/png"), big, Want.IMAGE)).toBe("TooLarge");
    expect(gateError(typed("image/png"), big, Want.PROBE)).toBeNull();
    expect(gateError(typed("image/png"), MAX_IMAGE_BYTES, Want.IMAGE)).toBeNull();
    for (const [mime, ok] of [
      ["image/webp", true],
      ["", true],
      ["application/octet-stream", true],
      ["binary/octet-stream", true],
      ["image/svg+xml", false],
      ["text/xml", false],
      ["application/json", false],
    ] as const) {
      expect([mime, imageTypeOk(mime)]).toEqual([mime, ok]);
    }
    expect(new FetchError("Timeout").isTimeout()).toBe(true);
    expect(new FetchError("DnsTimeout").isTimeout()).toBe(true);
    expect(FetchError.Status(404).isTimeout()).toBe(false);
  });
});

// Not Rust unit tests: the pinned connection against local servers.
// The Rust crate runs this table in its database tests through `Policy::LoopbackForTests`.

const HEAD = `<html><head><title>Fallback</title><meta property="og:title" content="Hello &amp; welcome">
<meta property="og:description" content="A page"><meta property="og:site_name" content="Example">
<meta property="og:type" content="article"><link rel="canonical" href="/canonical"></head><body>`;

const html = (body: string): Response => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
const moved = (to: string): Response => new Response(null, { status: 302, headers: { location: to } });

interface Seen {
  host: string | null;
  path: string;
  headers: Record<string, string>;
}

const seen: Seen[] = [];
const asked: string[] = [];
let slowAborted = false;

function route(req: Request): Response | Promise<Response> {
  const url = new URL(req.url);
  seen.push({ host: req.headers.get("host"), path: url.pathname + url.search, headers: Object.fromEntries(req.headers) });
  const hop = /^\/hop\/(\d+)$/.exec(url.pathname);
  if (hop !== null) {
    const n = Number(hop[1]);
    return moved(n === 0 ? "/page" : `/hop/${n - 1}`);
  }
  switch (url.pathname) {
    case "/page":
      return html(HEAD);
    case "/to-private":
      return moved("http://private.example.com/page");
    case "/to-ip":
      return moved("http://127.0.0.1/page");
    case "/to-other":
      return moved("http://other.example.com/page");
    case "/no-location":
      return new Response(null, { status: 301 });
    case "/json":
      return new Response("{}", { headers: { "content-type": "application/json" } });
    case "/gzip":
      return new Response("x", { headers: { "content-type": "text/html", "content-encoding": "gzip" } });
    case "/huge":
      return html(`<html><head><title>Big</title>${" ".repeat(MAX_PAGE_BYTES * 2)}`);
    case "/chunked": {
      const parts = ["<html><he", "ad><title>Chunked</title>", "</head><body>never read"];
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const next = parts.shift();
          if (next === undefined) {
            controller.close();
            return;
          }
          await Bun.sleep(5);
          controller.enqueue(bytes(next));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/html" } });
    }
    case "/image":
      return new Response(PNG, {
        headers: { "content-type": "image/png" },
      });
    case "/big-image":
      return new Response(new Uint8Array(MAX_IMAGE_BYTES + 1), { headers: { "content-type": "image/png" } });
    case "/slow":
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(html(HEAD)), 30_000);
        req.signal.addEventListener("abort", () => {
          slowAborted = true;
          clearTimeout(timer);
          resolve(html(HEAD));
        });
      });
    default:
      return new Response("", { status: 404 });
  }
}

function resolver(host: string): string[] {
  asked.push(host);
  switch (host) {
    case "private.example.com":
      return ["10.0.0.1"];
    case "mixed.example.com":
      return ["127.0.0.1", "192.168.0.1"];
    case "nowhere.example.com":
      return [];
    default:
      return ["127.0.0.1"];
  }
}

let server: ReturnType<typeof Bun.serve> | null = null;
let local: Policy = { kind: "Public" };
const soon = (ms: number): number => performance.now() + ms;
const get = (path: string, host: string): string => `http://${host}${path}`;

beforeAll(() => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: route });
  local = { kind: "LoopbackForTests", port: server.port ?? 0, resolve: resolver };
});

afterAll(() => {
  server?.stop(true);
});

describe("unfurl pinned fetcher", () => {
  test("the connection dials only the vetted address and keeps the host", async () => {
    seen.length = 0;
    asked.length = 0;
    // `site.example.com` resolves nowhere real: only the policy's answer (127.0.0.1) can have reached the server.
    const fetched = await page(local, "http://site.example.com/hop/1?x=1", [], soon(10_000));
    expect(fetched.url.key).toBe("http://site.example.com/page");
    expect(fetched.truncated).toBe(true);
    expect(asked).toEqual(["site.example.com", "site.example.com", "site.example.com"]);
    expect(seen.map((s) => [s.host, s.path])).toEqual([
      ["site.example.com", "/hop/1?x=1"],
      ["site.example.com", "/hop/0"],
      ["site.example.com", "/page"],
    ]);
    const headers = seen[2]?.headers ?? {};
    expect(headers["user-agent"]).toBe(USER_AGENT);
    expect(headers["accept"]).toBe("text/html,application/xhtml+xml;q=0.9,*/*;q=0.1");
    expect(headers["accept-language"]).toBe("en-US,en;q=0.8");
    expect(headers["accept-encoding"]).toBe("identity");
    expect(headers["connection"]).toBe("close");
    expect(headers["referer"]).toBeUndefined();

    seen.length = 0;
    asked.length = 0;
    const other = await page(local, get("/to-other", "site.example.com"), [], soon(10_000));
    expect(other.url.key).toBe("http://other.example.com/page");
    expect(asked).toEqual(["site.example.com", "other.example.com"]);
  });

  test("every hop is checked and every failure has its code", async () => {
    const error = async (path: string, host: string): Promise<string> => {
      const e = await refusal(page(local, get(path, host), ["work.example.com"], soon(10_000)));
      return e.kind === "Status" ? `Status(${e.status})` : e.kind;
    };
    expect(await error("/hop/3", "site.example.com")).toBe("TooManyRedirects");
    expect(await error("/to-private", "site.example.com")).toBe("PrivateAddress");
    expect(await error("/to-ip", "site.example.com")).toBe("RedirectRefused");
    expect(await error("/page", "private.example.com")).toBe("PrivateAddress");
    // one bad answer refuses all
    expect(await error("/page", "mixed.example.com")).toBe("PrivateAddress");
    expect(await error("/page", "nowhere.example.com")).toBe("Dns");
    // the server's own domain
    expect(await error("/page", "work.example.com")).toBe("Url");
    expect(await error("/no-location", "site.example.com")).toBe("RedirectWithoutLocation");
    expect(await error("/missing", "site.example.com")).toBe("Status(404)");
    expect(await error("/json", "site.example.com")).toBe("ContentType");
    expect(await error("/gzip", "site.example.com")).toBe("Encoding");
    const huge = await page(local, get("/huge", "site.example.com"), [], soon(10_000));
    expect([huge.body.length, huge.truncated]).toEqual([MAX_PAGE_BYTES, true]);
    const chunked = await page(local, get("/chunked", "site.example.com"), [], soon(10_000));
    expect(new TextDecoder().decode(chunked.body).startsWith("<html><head><title>Chunked</title></head>")).toBe(true);
    expect([chunked.truncated, chunked.content_length]).toEqual([true, null]);
    const found = await image(local, get("/image", "site.example.com"), [], soon(10_000));
    expect([found.bytes.length, found.kind]).toEqual([PNG.length, "Png"]);
    expect((await refusal(image(local, get("/big-image", "site.example.com"), [], soon(10_000)))).kind).toBe("TooLarge");
    const probe = await fetch(local, get("/big-image", "site.example.com"), [], Want.PROBE, soon(10_000));
    expect([probe.body.length, probe.truncated, probe.content_length]).toEqual([
      MAX_PROBE_BYTES,
      true,
      MAX_IMAGE_BYTES + 1,
    ]);
    expect((await refusal(image(local, get("/page", "site.example.com"), [], soon(10_000)))).kind).toBe(
      "ContentType",
    );
  });

  test("the deadline covers the whole fetch and cancels it", async () => {
    slowAborted = false;
    const started = performance.now();
    const slow = await refusal(page(local, get("/slow", "site.example.com"), [], soon(1_000)));
    expect(slow.kind).toBe("Timeout");
    expect(performance.now() - started).toBeLessThan(5_000);
    await Bun.sleep(100);
    expect(slowAborted).toBe(true);
    expect((await refusal(page(local, "http://site.example.com/page", [], performance.now()))).kind).toBe("Timeout");
    expect((await refusal(page({ kind: "Public" }, "http://localhost/", [], soon(5_000)))).kind).toBe("Url");
  });

  test("public answers are sorted and every one must be public", () => {
    const pub: Policy = { kind: "Public" };
    expect(validated(pub, [at("2606:4700::1111"), at("93.184.216.34"), at("1.1.1.1"), at("93.184.216.34")])).toEqual([
      at("1.1.1.1"),
      at("93.184.216.34"),
      at("2606:4700::1111"),
    ]);
    const kindOf = (answers: { ip: string; port: number }[]): string => {
      try {
        validated(pub, answers);
        return "ok";
      } catch (error) {
        if (error instanceof FetchError) return error.kind;
        throw error;
      }
    };
    expect(kindOf([])).toBe("Dns");
    expect(kindOf([at("93.184.216.34"), at("10.0.0.1")])).toBe("PrivateAddress");
    expect(kindOf([at("::ffff:93.184.216.34")])).toBe("PrivateAddress");
    expect(kindOf([at("fe80::1%2")])).toBe("PrivateAddress");
    expect(kindOf([at("2606:4700::1111%2")])).toBe("PrivateAddress");
    expect(kindOf([at("127.0.0.1")])).toBe("PrivateAddress");
    const loop: Policy = { kind: "LoopbackForTests", port: 1, resolve: () => [] };
    expect(validated(loop, [at("127.0.0.1"), at("127.0.0.1")])).toEqual([at("127.0.0.1")]);
    expect(() => validated(loop, [at("127.0.0.2")])).toThrow(FetchError);
  });

  // TS only: the address checked is the address dialled.
  // A host that answers a refused address on its next lookup is DNS rebinding.
  // It is refused at that hop, before any connection.
  test("a host that rebinds between hops is refused before it is dialled", async () => {
    seen.length = 0;
    let lookups = 0;
    const rebinding: Policy = {
      kind: "LoopbackForTests",
      port: server?.port ?? 0,
      resolve: () => (++lookups === 1 ? ["127.0.0.1"] : ["127.0.0.2"]),
    };
    const e = await refusal(page(rebinding, "http://rebind.example.com/hop/0", [], soon(10_000)));
    expect([e.kind, lookups, seen.map((s) => s.path)]).toEqual(["PrivateAddress", 2, ["/hop/0"]]);
  });

  // TS only: a proxy named in the environment is never used; the request goes straight to the vetted address.
  test("proxies in the environment are never used", async () => {
    const proxied: string[] = [];
    const proxy = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, data) {
          proxied.push(Buffer.from(data).toString("latin1").split("\r\n")[0] ?? "");
          socket.end();
        },
      },
    });
    const names = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NODE_USE_ENV_PROXY"];
    const saved = names.map((name) => process.env[name]);
    for (const name of names) process.env[name] = name === "NODE_USE_ENV_PROXY" ? "1" : `http://127.0.0.1:${proxy.port}`;
    try {
      seen.length = 0;
      const fetched = await page(local, get("/page", "site.example.com"), [], soon(10_000));
      expect([fetched.url.key, seen.length, proxied]).toEqual(["http://site.example.com/page", 1, []]);
    } finally {
      names.forEach((name, i) => {
        const value = saved[i];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      });
      proxy.stop(true);
    }
  });
});

const text = (f: { body: Uint8Array; truncated: boolean }): [string, boolean] => [
  new TextDecoder().decode(f.body),
  f.truncated,
];

// A raw TCP server: the exact request head is read off the socket and the reply is written as given.
async function rawServer(reply: (request: string) => string): Promise<{ port: number; requests: string[]; stop: () => void }> {
  const requests: string[] = [];
  const listener = Bun.listen<{ buf: string }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { buf: "" };
      },
      data(socket, data) {
        socket.data.buf += Buffer.from(data).toString("latin1");
        if (socket.data.buf.includes("\r\n\r\n")) {
          requests.push(socket.data.buf);
          socket.write(Buffer.from(reply(socket.data.buf), "latin1"));
          socket.end();
        }
      },
    },
  });
  return { port: listener.port, requests, stop: () => listener.stop(true) };
}

// The exact request head, read off a raw socket, and the framings hyper accepted.
describe("unfurl wire", () => {
  test("the request head is what hyper wrote", async () => {
    const raw = await rawServer(() => "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 21\r\n\r\n<title>T</title></hea");
    try {
      const policy: Policy = { kind: "LoopbackForTests", port: raw.port, resolve: () => ["127.0.0.1"] };
      const fetched = await page(policy, "http://Site.Example.com/a%20b?q=1&r#frag", [], soon(5_000));
      expect(raw.requests[0]).toBe(
        "GET /a%20b?q=1&r HTTP/1.1\r\n" +
          "accept: text/html,application/xhtml+xml;q=0.9,*/*;q=0.1\r\n" +
          "accept-language: en-US,en;q=0.8\r\n" +
          "accept-encoding: identity\r\n" +
          "connection: close\r\n" +
          `user-agent: ${USER_AGENT}\r\n` +
          "host: site.example.com\r\n\r\n",
      );
      expect([new TextDecoder().decode(fetched.body), fetched.truncated, fetched.content_length]).toEqual([
        "<title>T</title></hea",
        false,
        21,
      ]);
    } finally {
      raw.stop();
    }
  });

  test("framings and broken answers", async () => {
    const replies: Record<string, string> = {
      "/short": "HTTP/1.1 200 OK\r\ncontent-type: image/png\r\ncontent-length: 50\r\n\r\n\x89PNG",
      "/short-page": "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 50\r\n\r\n<title>x",
      "/close": "HTTP/1.0 200 OK\r\ncontent-type: text/html\r\n\r\n<title>closed</title>",
      "/continue": "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 3\r\n\r\nabc",
      "/garbage": "SPDY/9 200 OK\r\n\r\n",
      "/bad-length": "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 1, 2\r\n\r\nx",
      "/bad-chunk": "HTTP/1.1 200 OK\r\ncontent-type: image/png\r\ntransfer-encoding: chunked\r\n\r\nzz\r\n",
      "/latin-location": "HTTP/1.1 302 Found\r\nlocation: /\xe9\r\n\r\n",
      "/latin-type": "HTTP/1.1 200 OK\r\ncontent-type: image/\xe9\r\ncontent-length: 4\r\n\r\nGIF8",
      "/empty": "",
      "/switch": "HTTP/1.1 101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade\r\n\r\n",
      "/chunked":
        "HTTP/1.1 200 OK\r\ncontent-type: image/gif\r\ntransfer-encoding: gzip, chunked\r\ncontent-length: 2\r\n\r\n" +
        "4;name=value\r\nGIF8\r\n3 \r\n9a!\r\n0\r\ntrailer: x\r\n\r\n",
      "/chunked-plain":
        "HTTP/1.1 200 OK\r\ncontent-type: image/gif\r\ntransfer-encoding: gzip, chunked\r\n\r\n" +
        "4;name=value\r\nGIF8\r\n3\r\n9a!\r\n0\r\ntrailer: x\r\n\r\n",
      "/chunked-cut": "HTTP/1.1 200 OK\r\ncontent-type: image/gif\r\ntransfer-encoding: chunked\r\n\r\n4\r\nGIF8\r\n",
    };
    const raw = await rawServer((request) => {
      const path = /^GET (\S+)/.exec(request)?.[1] ?? "";
      return replies[path] ?? "HTTP/1.1 404 Not Found\r\n\r\n";
    });
    try {
      const policy: Policy = { kind: "LoopbackForTests", port: raw.port, resolve: () => ["127.0.0.1"] };
      expect((await refusal(image(policy, onSite("/short"), [], soon(5_000)))).kind).toBe("Protocol");
      const shortPage = await page(policy, onSite("/short-page"), [], soon(5_000));
      expect([new TextDecoder().decode(shortPage.body), shortPage.truncated]).toEqual(["<title>x", true]);
      const closed = await page(policy, onSite("/close"), [], soon(5_000));
      expect([new TextDecoder().decode(closed.body), closed.truncated, closed.content_length]).toEqual([
        "<title>closed</title>",
        false,
        null,
      ]);
      expect(new TextDecoder().decode((await page(policy, onSite("/continue"), [], soon(5_000))).body)).toBe("abc");
      expect((await refusal(page(policy, onSite("/garbage"), [], soon(5_000)))).kind).toBe("Protocol");
      expect((await refusal(page(policy, onSite("/bad-length"), [], soon(5_000)))).kind).toBe("Protocol");
      expect((await refusal(fetch(policy, onSite("/bad-chunk"), [], Want.PROBE, soon(5_000)))).kind).toBe("Protocol");
      expect((await refusal(page(policy, onSite("/latin-location"), [], soon(5_000)))).kind).toBe(
        "RedirectWithoutLocation",
      );
      // A type that is not visible ASCII reads as none: an unlabeled blob, allowed for images.
      expect((await fetch(policy, onSite("/latin-type"), [], Want.IMAGE, soon(5_000))).body.length).toBe(4);
      expect((await refusal(page(policy, onSite("/empty"), [], soon(5_000)))).kind).toBe("Protocol");
      // release notes: an unasked-for 101 is a broken answer (Node's client drops the connection); hyper's was a status.
      expect((await refusal(page(policy, onSite("/switch"), [], soon(5_000)))).kind).toBe("Protocol");
      // release notes: llhttp refuses an answer with both Transfer-Encoding and Content-Length as malformed.
      // It also refuses a chunk size followed by a space. hyper read both chunked.
      // The same chunks framed cleanly still read.
      expect((await refusal(fetch(policy, onSite("/chunked"), [], Want.IMAGE, soon(5_000)))).kind).toBe("Protocol");
      const chunked = await fetch(policy, onSite("/chunked-plain"), [], Want.IMAGE, soon(5_000));
      expect([new TextDecoder().decode(chunked.body), chunked.truncated, chunked.content_length]).toEqual([
        "GIF89a!",
        false,
        null,
      ]);
      expect((await refusal(fetch(policy, onSite("/chunked-cut"), [], Want.IMAGE, soon(5_000)))).kind).toBe("Protocol");
      const cutProbe = await fetch(policy, onSite("/chunked-cut"), [], Want.PROBE, soon(5_000));
      expect([new TextDecoder().decode(cutProbe.body), cutProbe.truncated]).toEqual(["GIF8", true]);
    } finally {
      raw.stop();
    }
  });

  test("nothing listening is a connect failure", async () => {
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = probe.port;
    probe.stop(true);
    const policy: Policy = { kind: "LoopbackForTests", port, resolve: () => ["127.0.0.1"] };
    expect((await refusal(page(policy, "http://site.example.com/", [], soon(5_000)))).kind).toBe("Connect");
  });
});

// TLS: the vetted address is dialed, the URL's host is the SNI name and the certificate must carry it.
describe("unfurl tls", () => {
  let dir = "";
  let ca = "";
  let tlsServer: ReturnType<typeof Bun.serve> | null = null;
  const tlsSeen: (string | null)[] = [];

  function openssl(args: string[]): boolean {
    try {
      return Bun.spawnSync(["openssl", ...args], { cwd: dir, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
    } catch {
      return false;
    }
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "omz-unfurl-tls-"));
    writeFileSync(join(dir, "ext.cnf"), "subjectAltName=DNS:site.example.com\n");
    const made =
      openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=Unfurl Test CA"]) &&
      openssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=site.example.com"]) &&
      openssl(["x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "ext.cnf"]);
    if (!made) throw new Error("openssl could not make the test certificates");
    ca = readFileSync(join(dir, "ca.pem"), "utf8");
    tlsServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: readFileSync(join(dir, "leaf.pem"), "utf8"), key: readFileSync(join(dir, "leaf.key"), "utf8") },
      fetch(req) {
        tlsSeen.push(req.headers.get("host"));
        return html(HEAD);
      },
    });
  });

  afterAll(() => {
    tlsServer?.stop(true);
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  });

  test("tls goes to the vetted address with the host as its name", async () => {
    const port = tlsServer?.port ?? 0;
    const trusted: Policy = { kind: "LoopbackForTests", port, resolve: () => ["127.0.0.1"], ca };
    const fetched = await page(trusted, "https://site.example.com/page", [], soon(10_000));
    expect(fetched.url.key).toBe("https://site.example.com/page");
    expect(new TextDecoder().decode(fetched.body).includes("Hello &amp; welcome")).toBe(true);
    expect(tlsSeen).toEqual(["site.example.com"]);
    // The same address under another name: the certificate does not carry it.
    expect((await refusal(page(trusted, "https://other.example.com/page", [], soon(10_000)))).kind).toBe("Connect");
    // The system roots do not trust the test authority.
    const untrusted: Policy = { kind: "LoopbackForTests", port, resolve: () => ["127.0.0.1"] };
    expect((await refusal(page(untrusted, "https://site.example.com/page", [], soon(10_000)))).kind).toBe("Connect");
    expect(tlsSeen).toEqual(["site.example.com"]);
  });

  // rustls fails a read when the peer closes without `close_notify`, so a body framed by the close fails.
  // A page or probe keeps what arrived, cut. A whole image is refused. A clean TLS close is a clean end.
  test("a tls close without close_notify breaks a body read to the close", async () => {
    const png = Buffer.from(PNG);
    const closer = tls.createServer(
      { cert: readFileSync(join(dir, "leaf.pem"), "utf8"), key: readFileSync(join(dir, "leaf.key"), "utf8") },
      (socket) => {
        let head = "";
        socket.on("data", (chunk: Buffer) => {
          head += chunk.toString("latin1");
          if (!head.includes("\r\n\r\n")) return;
          const path = /^GET (\S+)/.exec(head)?.[1] ?? "";
          const type = path.includes("image") ? "image/png" : "text/html";
          const body = path.includes("image") ? png : Buffer.from("<title>closed</title>");
          const length = path.includes("length") ? `content-length: ${body.length}\r\n` : "";
          socket.write(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ncontent-type: ${type}\r\n${length}\r\n`), body]));
          // `end()` sends close_notify first; `destroy()` only closes the TCP connection.
          if (path.startsWith("/clean")) socket.end();
          else socket.destroy();
        });
      },
    );
    await new Promise<void>((resolve) => closer.listen(0, "127.0.0.1", resolve));
    const port = (closer.address() as AddressInfo).port;
    const trusted: Policy = { kind: "LoopbackForTests", port, resolve: () => ["127.0.0.1"], ca };
    try {
      expect(text(await page(trusted, "https://site.example.com/clean", [], soon(10_000)))).toEqual([
        "<title>closed</title>",
        false,
      ]);
      expect(text(await page(trusted, "https://site.example.com/cut", [], soon(10_000)))).toEqual([
        "<title>closed</title>",
        true,
      ]);
      expect((await image(trusted, "https://site.example.com/clean-image", [], soon(10_000))).bytes.length).toBe(
        PNG.length,
      );
      expect((await refusal(image(trusted, "https://site.example.com/cut-image", [], soon(10_000)))).kind).toBe(
        "Protocol",
      );
      const probe = await fetch(trusted, "https://site.example.com/cut-image", [], Want.PROBE, soon(10_000));
      expect([probe.body.length, probe.truncated]).toEqual([PNG.length, true]);
      // A body framed by its length ends before the close, so the close does not cut it.
      expect((await image(trusted, "https://site.example.com/cut-length-image", [], soon(10_000))).bytes.length).toBe(
        PNG.length,
      );
    } finally {
      closer.close();
    }
  });
});

// A dropped handler future cancels its fetch.
// The caller's signal aborts the connection. The fetch rejects with the signal's reason, never a fetch error.
describe("unfurl cancellation", () => {
  test("an aborted signal cancels the fetch", async () => {
    slowAborted = false;
    const control = new AbortController();
    const reason = new Error("client gone");
    setTimeout(() => control.abort(reason), 200);
    const started = performance.now();
    let caught: unknown = null;
    try {
      await page(local, get("/slow", "site.example.com"), [], soon(10_000), control.signal);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(reason);
    expect(performance.now() - started).toBeLessThan(5_000);
    await Bun.sleep(100);
    expect(slowAborted).toBe(true);
    let early: unknown = null;
    try {
      await page(local, get("/page", "site.example.com"), [], soon(10_000), control.signal);
    } catch (error) {
      early = error;
    }
    expect(early).toBe(reason);
  });
});
