import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import http2 from "node:http2";
import net from "node:net";
import { join } from "node:path";
import tls from "node:tls";

import {
  BadScheme,
  RedirectError,
} from "../../core/index.ts";
import { detect, getText, merge, parseInterfaces, PublicIp, type Remembered, rememberedIn } from "./host.ts";
import { createSimpleSelfSigned, type KeyPair } from "./x509.ts";

/// A remembered public IP in memory, recording what was written.
function memory(ip: string | undefined): Remembered & { written: string[] } {
  const written: string[] = [];
  let now = ip;
  return {
    written,
    read: () => now,
    write: (next) => {
      written.push(next);
      now = next;
    },
  };
}

describe("host", () => {
  test("env value picks the lookup", () => {
    expect(PublicIp.fromEnv(undefined)).toEqual(PublicIp.Lookup);
    expect(PublicIp.fromEnv("none")).toEqual(PublicIp.Skip);
    expect(PublicIp.fromEnv(" ")).toEqual(PublicIp.Skip);
    expect(PublicIp.fromEnv("203.0.113.7")).toEqual(PublicIp.Given("203.0.113.7"));
    expect(PublicIp.fromEnv("nope")).toEqual(PublicIp.Lookup);
  });

  test("interfaces skip loopback bridges and link local", () => {
    const json = `[
      {"ifname":"lo","addr_info":[{"family":"inet","local":"127.0.0.1","scope":"host"}]},
      {"ifname":"enp39s0","addr_info":[{"family":"inet","local":"10.0.0.5","scope":"global"},
                                      {"family":"inet","local":"169.254.1.1","scope":"link"}]},
      {"ifname":"flannel.1","addr_info":[{"family":"inet","local":"10.42.0.0","scope":"global"}]},
      {"ifname":"cni0","addr_info":[{"family":"inet","local":"10.42.0.1","scope":"global"}]},
      {"ifname":"wg0","addr_info":[{"family":"inet","local":"100.64.0.2","scope":"global"}]},
      {"ifname":"eth1"}
    ]`;
    expect(parseInterfaces(json)).toEqual(["10.0.0.5", "100.64.0.2"]);
    expect(parseInterfaces("not json")).toEqual([]);
  });

  test("public comes first without duplicates", () => {
    expect(merge("203.0.113.7", ["10.0.0.5", "203.0.113.7"])).toEqual(["203.0.113.7", "10.0.0.5"]);
    expect(merge(undefined, ["10.0.0.5"])).toEqual(["10.0.0.5"]);
    expect(merge(undefined, [])).toEqual(["127.0.0.1"]);
  });

  test("a given public ip leads the list", async () => {
    const hosts = await detect(PublicIp.Given("203.0.113.7"));
    expect(hosts[0]).toBe("203.0.113.7");
    expect(hosts.includes("127.0.0.1")).toBe(false);
  });

  test("a failed lookup keeps the remembered public ip instead of moving to an interface address", async () => {
    const remembered = memory("203.0.113.7");
    const hosts = await detect(PublicIp.Lookup, { remembered, look: () => Promise.resolve(undefined) });
    expect([hosts[0], remembered.written]).toEqual(["203.0.113.7", []]);
  });

  test("a slow lookup does not hold the start when the public ip is known; its answer is kept for the next one", async () => {
    const remembered = memory("203.0.113.7");
    const { promise: slow, resolve: answer } = Promise.withResolvers<string | undefined>();
    const started = Date.now();
    const hosts = await detect(PublicIp.Lookup, { remembered, look: () => slow });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(hosts[0]).toBe("203.0.113.7");
    answer("198.51.100.4");
    await slow;
    await Bun.sleep(0);
    expect(remembered.written).toEqual(["198.51.100.4"]);
  });

  test("a lookup that answers in time leads, and a new answer is remembered", async () => {
    const remembered = memory("203.0.113.7");
    const hosts = await detect(PublicIp.Lookup, { remembered, look: () => Promise.resolve("198.51.100.4") });
    expect([hosts[0], remembered.written]).toEqual(["198.51.100.4", ["198.51.100.4"]]);
    const first = memory(undefined);
    const fresh = await detect(PublicIp.Lookup, { remembered: first, look: () => Promise.resolve("198.51.100.9") });
    expect([fresh[0], first.written]).toEqual(["198.51.100.9", ["198.51.100.9"]]);
  });

  test("the remembered public ip lives in the data directory, readable by root only", () => {
    const dir = mkdtempSync(join(tmpdir(), "omz-public-ip-"));
    try {
      const remembered = rememberedIn(dir);
      expect(remembered.read()).toBeUndefined();
      remembered.write("203.0.113.7");
      expect([remembered.read(), statSync(join(dir, "public-ip")).mode & 0o777]).toEqual(["203.0.113.7", 0o600]);
      writeFileSync(join(dir, "public-ip"), "not an ip\n");
      expect(remembered.read()).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // serde details of the `ip -j` answer (no Rust twin).
  test("one bad entry drops the whole answer, as serde does", () => {
    expect(parseInterfaces('[{"ifname":"eth0","addr_info":[{"local":"nope","scope":"global"}]}]')).toEqual([]);
    expect(parseInterfaces('[{"addr_info":[]}]')).toEqual([]);
    // `#[serde(default)]` is for a missing key only, and an `IpAddr` is Rust's parser (no leading zeros).
    expect(parseInterfaces('[{"ifname":"eth0","addr_info":null}]')).toEqual([]);
    expect(parseInterfaces('[{"ifname":"eth0","addr_info":[{"local":"010.0.0.1","scope":"global"}]}]')).toEqual([]);
    expect(parseInterfaces('[{"ifname":"eth0"},{"ifname":"eth1","addr_info":[{"local":"10.0.0.9","scope":"global"}]}]')).toEqual([
      "10.0.0.9",
    ]);
    expect(parseInterfaces('[{"ifname":"eth0","addr_info":[{"local":"fd00::1","scope":"global"}]}]')).toEqual([]);
    expect(parseInterfaces('[{"ifname":"eth0","addr_info":[{"local":null,"scope":"global"},{"local":"10.1.1.1","scope":"global"}]}]')).toEqual(["10.1.1.1"]);
  });
});

/// What `promise` rejects with.
async function failure(promise: Promise<string>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("no error");
}

/// The request line and header lines of `head`, names lower-cased, without the `connection` line node:http adds
/// (header case, that line and their place on the wire follow node:http: release notes).
function sent(head: string): string[] {
  const [line = "", ...rest] = head.split("\r\n\r\n")[0]?.split("\r\n") ?? [];
  const headers = rest.map((header) => {
    const at = header.indexOf(":");
    return `${header.slice(0, at).toLowerCase()}:${header.slice(at + 1)}`;
  });
  return [line, ...headers.filter((header) => !header.startsWith("connection:"))];
}

/// `rawHeaders` as `name: value` lines, names lower-cased, without `connection` (see `sent`).
function rawSent(raw: readonly string[]): string[] {
  const lines: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = (raw[i] ?? "").toLowerCase();
    if (name !== "connection") lines.push(`${name}: ${raw[i + 1] ?? ""}`);
  }
  return lines;
}

// Expected headers match reqwest 0.13.5 with rustls and no `gzip` against the same local HTTP/1.1 servers.
// It sends `accept`, `referer` after a redirect, and `host`, in that order, with no user-agent.
// Failures use core `HttpClient` errors.
describe("public ip request", () => {
  let key: KeyPair;
  let plain: net.Server;
  let plainPort = 0;
  /// Every request head the plain server got, and a promise per connection that settles when it closes.
  const heads: string[] = [];
  const closed: Promise<void>[] = [];

  beforeAll(async () => {
    key = await createSimpleSelfSigned(["127.0.0.1"]);
    // Every answer closes its connection; core's client retries a request on a pooled connection the server
    // just closed, as reqwest did.
    plain = net.createServer((socket) => {
      closed.push(new Promise((resolve) => socket.on("close", () => resolve())));
      socket.on("error", () => undefined);
      socket.on("data", (data) => {
        const head = data.toString("latin1");
        heads.push(head);
        const path = head.split(" ")[1] ?? "";
        if (path === "/ip") socket.end("HTTP/1.1 200 OK\r\ncontent-length: 13\r\n\r\n203.0.113.7\r\n");
        else if (path === "/bom") socket.end(Buffer.from([...Buffer.from("HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\n"), 0xef, 0xbb, 0xbf, 0x31, 0xff]));
        else if (path.startsWith("/hop")) {
          const n = Number(path.slice(4));
          socket.end(`HTTP/1.1 302 Found\r\nlocation: /hop${n + 1}\r\ncontent-length: 0\r\n\r\n`);
        } else if (path === "/once") socket.end("HTTP/1.1 301 Moved\r\nlocation: /ip#frag\r\ncontent-length: 0\r\n\r\n");
        else if (path === "/ftp") socket.end("HTTP/1.1 302 Found\r\nlocation: ftp://x/\r\ncontent-length: 0\r\n\r\n");
        else if (path === "/404") socket.end("HTTP/1.1 404 Not Found\r\ncontent-length: 9\r\n\r\nNot Found");
        else if (path === "/short") socket.end("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n1.2");
        else if (path === "/slow") socket.write("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n1.2");
        else if (path === "/close") socket.end();
        // `/hang` never answers.
      });
    });
    await new Promise<void>((resolve) => plain.listen(0, "127.0.0.1", () => resolve()));
    plainPort = (plain.address() as net.AddressInfo).port;
  });

  afterAll(() => {
    plain.close();
  });

  const at = (path: string): string => `http://127.0.0.1:${plainPort}${path}`;

  test("http/1.1 sends accept then host, and nothing else", async () => {
    heads.length = 0;
    expect(await getText(at("/ip"))).toBe("203.0.113.7\r\n");
    expect(heads.map(sent)).toEqual([["GET /ip HTTP/1.1", "accept: */*", `host: 127.0.0.1:${plainPort}`]]);
  });

  test("the body is lossy utf-8 with its bom kept, whatever the status", async () => {
    expect(await getText(at("/bom"))).toBe("\uFEFF1\uFFFD");
    expect(await getText(at("/404"))).toBe("Not Found");
  });

  test("a redirect sends a referer and drops the fragment", async () => {
    heads.length = 0;
    expect(await getText(at("/once"))).toBe("203.0.113.7\r\n");
    expect(heads.map(sent)).toEqual([
      ["GET /once HTTP/1.1", "accept: */*", `host: 127.0.0.1:${plainPort}`],
      ["GET /ip HTTP/1.1", "accept: */*", `referer: ${at("/once")}`, `host: 127.0.0.1:${plainPort}`],
    ]);
  });

  test("ten redirects are followed, the eleventh fails", async () => {
    heads.length = 0;
    expect(await failure(getText(at("/hop0")))).toBeInstanceOf(RedirectError);
    expect(heads.length).toBe(11);
    expect(await failure(getText(at("/ftp")))).toBeInstanceOf(BadScheme);
  });

  test("the timeout cancels the request and closes the connection", async () => {
    closed.length = 0;
    const hang = await failure(getText(at("/hang"), { timeoutMs: 200 }));
    expect((hang as Error).name).toBe("TimeoutError");
    const slow = await failure(getText(at("/slow"), { timeoutMs: 200 }));
    expect((slow as Error).name).toBe("TimeoutError");
    expect(closed.length).toBe(2);
    await Promise.all(closed);
  });

  test("connection failures reject", async () => {
    // A connection closed before the answer, a body shorter than its length, and a refused connection.
    expect(await failure(getText(at("/close")))).toBeInstanceOf(Error);
    expect(await failure(getText(at("/short")))).toBeInstanceOf(Error);
    const refused = await failure(getText("http://127.0.0.1:1/"));
    expect((refused as { code?: unknown }).code).toBe("ECONNREFUSED");
  });

  test("https sends accept then host over http/1.1, and checks the certificate", async () => {
    const seen: string[][] = [];
    const server = http2.createSecureServer({ cert: key.cert, key: key.key, allowHTTP1: true }, (request, response) => {
      seen.push([request.httpVersion, ...rawSent(request.rawHeaders)]);
      if (request.url === "/go") {
        response.writeHead(301, { location: "/" });
        response.end();
      } else response.end("203.0.113.9\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const base = `https://127.0.0.1:${port}`;
      expect(await getText(`${base}/go`, { ca: [key.cert] })).toBe("203.0.113.9\n");
      expect(seen).toEqual([
        ["1.1", "accept: */*", `host: 127.0.0.1:${port}`],
        ["1.1", "accept: */*", `referer: ${base}/go`, `host: 127.0.0.1:${port}`],
      ]);
      const untrusted = await failure(getText(`${base}/`));
      expect((untrusted as { code?: unknown }).code).toBe("DEPTH_ZERO_SELF_SIGNED_CERT");
      expect(seen.length).toBe(2);
    } finally {
      server.close();
    }
  });

  test("https without h2 sends accept then host", async () => {
    const got: { alpn: string | false | null; head: string }[] = [];
    const server = tls.createServer({ cert: key.cert, key: key.key, ALPNProtocols: ["http/1.1"] }, (socket) => {
      socket.on("data", (data) => {
        got.push({ alpn: socket.alpnProtocol, head: sent(data.toString("latin1")).join("\n") });
        socket.end("HTTP/1.1 200 OK\r\ncontent-length: 4\r\n\r\n1.2\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    try {
      expect(await getText(`https://127.0.0.1:${port}/x?y=1#z`, { ca: [key.cert] })).toBe("1.2\n");
      expect(got).toEqual([
        { alpn: "http/1.1", head: `GET /x?y=1 HTTP/1.1\naccept: */*\nhost: 127.0.0.1:${port}` },
      ]);
    } finally {
      server.close();
    }
  });
});

// The v0.2.5 lookup used webpki to check server certificates.
// It rejects two certificates that BoringSSL accepts under a trusted root.
// Core's `HttpClient` adds both rejections, and the lookup preserves them.
describe("the lookup refuses what webpki refused", () => {
  const dir = join(import.meta.dir, "..", "..", "core", "testdata", "tls");
  const root = readFileSync(join(dir, "root.pem"), "utf8");

  async function refusedCode(name: string): Promise<{ code: unknown; bytes: number }> {
    const combined = readFileSync(join(dir, `${name}.pem`), "utf8");
    let bytes = 0;
    const server = tls.createServer({ cert: combined, key: combined }, (socket) => {
      socket.on("error", () => undefined);
      socket.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        socket.end("HTTP/1.1 200 OK\r\ncontent-length: 12\r\nconnection: close\r\n\r\n203.0.113.7\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      await getText(`https://localhost:${port}/`, { ca: [root] });
      return { code: "accepted", bytes };
    } catch (error) {
      let current: unknown = error;
      let code: unknown;
      for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth += 1) {
        const value = (current as { code?: unknown }).code;
        if (typeof value === "string" && value.startsWith("ERR_TLS_CERT_")) code = value;
        current = (current as { cause?: unknown }).cause;
      }
      return { code, bytes };
    } finally {
      server.close();
    }
  }

  test("a CA certificate presented as the server's own is refused before any request byte", async () => {
    expect(await refusedCode("caleaf")).toEqual({ code: "ERR_TLS_CERT_CA_USED_AS_END_ENTITY", bytes: 0 });
  });

  test("a leaf without subjectAltName is refused before any request byte", async () => {
    expect(await refusedCode("nosan")).toEqual({ code: "ERR_TLS_CERT_NO_SUBJECT_ALT_NAME", bytes: 0 });
  });

  test("a CA-issued leaf with subjectAltName is accepted", async () => {
    expect(await refusedCode("good")).toEqual({ code: "accepted", bytes: expect.any(Number) });
  });
});
