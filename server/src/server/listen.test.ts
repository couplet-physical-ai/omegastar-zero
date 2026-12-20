import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { closeSync, mkdtempSync, rmSync } from "node:fs";
import http2 from "node:http2";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import tls from "node:tls";

import { Hono, type MiddlewareHandler } from "hono";
import { getConnInfo } from "hono/bun";
import type { WSContext } from "hono/ws";

import { type OmzEnv, SocketAddr, upgradeWebSocket } from "../core/index.ts";
import {
  type App,
  ACCESS_DENIED_ALERT,
  ALPN_PROTOCOLS,
  type CertResolver,
  chooseAlpn,
  type ClientHelloInfo,
  drainOn,
  closeEarly,
  H2_GOAWAY_WAIT_MS,
  Handle,
  type HostEntry,
  ILLEGAL_PARAMETER_ALERT,
  layered,
  listenEarly,
  type Listeners,
  NO_APPLICATION_PROTOCOL_ALERT,
  type PemPair,
  type Peer,
  serveDomain,
  serveHostnames,
  serveOn,
  type ServeEnv,
  SHUTDOWN_GRACE_MS,
  type SniTable,
  syncPorts,
  takeInherited,
  type Tls,
} from "./listen.ts";
import { compose, routeTree } from "./compose.ts";
import { MAX_STREAM_ID } from "./h2fields.ts";
import { bounded, goaway, h2Connect, h2Events, h2Request, makeCert, parseClientHello, pinnedTls } from "./listen-testing.ts";
import { KeptObjects, type KeptPerCall } from "../core/testing.ts";
import { copyFd, listenersOf } from "../lib/update/handover.ts";
import { LISTEN_FDNAME } from "../lib/update/systemd.ts";
import { Watch } from "../core/watch.ts";

let dir = "";
const certs: Record<string, PemPair> = {};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "omz-listen-"));
  for (const name of ["pinned.test", "work.test", "other.test", "acme.test"]) certs[name] = makeCert(dir, name);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function pem(name: string): PemPair {
  const found = certs[name];
  if (found === undefined) throw new Error(`no certificate for ${name}`);
  return found;
}

const ACME = "acme-tls/1";

/// A TLS-ALPN-01 challenge offers exactly `acme-tls/1`, as rustls-acme's `is_tls_alpn_challenge`.
function isChallenge(alpn: readonly string[]): boolean {
  return alpn.length === 1 && alpn[0] === ACME;
}

/// Whether `pattern` (a name or a one-label wildcard) covers `name`, as setup's `CertInfo.covers`.
function covers(pattern: string, name: string): boolean {
  if (pattern === name) return true;
  if (!pattern.startsWith("*.")) return false;
  const dot = name.indexOf(".");
  return dot > 0 && name.slice(dot + 1) === pattern.slice(2);
}

/// Mirrors setup's certificate rules. An uploaded certificate wins when it covers the name.
/// Otherwise, the resolver uses the issued certificate or falls back to the pinned certificate.
/// A TLS-ALPN-01 hello receives its name's challenge certificate or a fatal alert.
/// The fake resolver handles every TLS-ALPN-01 hello.
class FakeResolver implements CertResolver {
  issued: Map<string, PemPair>;
  custom: { names: string[]; pair: PemPair } | undefined;
  /// Names with an ACME task, which answer challenges with the `acme.test` certificate.
  challenging = new Set<string>();
  readonly challenges: ClientHelloInfo[] = [];
  readonly hellos: ClientHelloInfo[] = [];
  readonly #listeners = new Set<() => void>();

  constructor(issued: string[]) {
    this.issued = new Map(issued.map((name) => [name, pem(name)]));
    this.challenging = new Set(issued);
  }

  resolve(serverName: string | undefined, alpn: readonly string[]): PemPair | undefined {
    const name = serverName === undefined || net.isIP(serverName) !== 0 ? undefined : serverName.toLowerCase();
    if (isChallenge(alpn)) return name !== undefined && this.challenging.has(name) ? pem("acme.test") : undefined;
    if (name !== undefined && this.custom?.names.some((pattern) => covers(pattern, name)) === true) {
      return this.custom.pair;
    }
    return (name === undefined ? undefined : this.issued.get(name)) ?? pem("pinned.test");
  }

  sniTable(): SniTable {
    const names = [...this.issued].map(([serverName, pair]) => ({ serverName, ...pair }));
    for (const serverName of this.custom?.names ?? []) names.unshift({ serverName, ...(this.custom as { pair: PemPair }).pair });
    return { fallback: pem("pinned.test"), names };
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  change(issued: string[], custom?: { names: string[]; pair: PemPair }): void {
    this.issued = new Map(issued.map((name) => [name, pem(name)]));
    this.custom = custom;
    for (const listener of this.#listeners) listener();
  }

  listenerCount(): number {
    return this.#listeners.size;
  }

  answerAcme(raw: net.Socket, first: Buffer, hello: ClientHelloInfo): boolean {
    this.hellos.push(hello);
    if (!isChallenge(hello.alpn)) return false;
    this.challenges.push(hello);
    if (hello.invalidServerName === true) {
      raw.end(ILLEGAL_PARAMETER_ALERT);
      return true;
    }
    const pair = this.resolve(hello.serverName, hello.alpn);
    if (pair === undefined) {
      raw.end(ACCESS_DENIED_ALERT);
      return true;
    }
    const replay = new Duplex({
      read() {
        raw.resume();
      },
      write(chunk, _encoding, done) {
        raw.write(chunk, done);
      },
      final(done) {
        raw.end();
        done();
      },
      destroy(error, done) {
        raw.destroy(error ?? undefined);
        done(error);
      },
    });
    replay.push(first);
    raw.on("data", (chunk: Buffer) => {
      if (!replay.push(chunk)) raw.pause();
    });
    raw.on("end", () => replay.push(null));
    const secure = new tls.TLSSocket(replay as unknown as net.Socket, { isServer: true, ALPNProtocols: [ACME], ...pair });
    secure.on("secure", () => secure.end());
    secure.on("error", () => secure.destroy());
    return true;
  }
}

/// The resolver of a server whose names `issued` have certificates.
function tableOf(issued: string[]): FakeResolver {
  return new FakeResolver(issued);
}

function tlsOf(resolver: FakeResolver): Tls {
  return { resolver, parseClientHello };
}

/// The subject's common name and the ALPN protocol of a TLS connection; `alpn` null sends no ALPN extension.
function handshake(
  port: number,
  servername?: string,
  alpn: string[] | null = ["http/1.1"],
): Promise<{ cn: string; alpn: string | false }> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host: "127.0.0.1", port, servername, rejectUnauthorized: false, ALPNProtocols: alpn ?? undefined },
      () => {
        const cn = String(socket.getPeerCertificate().subject?.CN ?? "");
        resolve({ cn, alpn: socket.alpnProtocol ?? false });
        socket.end();
      },
    );
    socket.on("error", reject);
  });
}

/// The first bytes a TLS client asking for `servername` with `alpn` sends: its ClientHello.
async function helloBytes(servername: string, alpn: string[] = ["http/1.1"]): Promise<Buffer> {
  const capture = net.createServer();
  const got = new Promise<Buffer>((resolve) => {
    capture.once("connection", (socket) => {
      socket.once("data", (chunk: Buffer) => {
        resolve(chunk);
        socket.destroy();
      });
    });
  });
  await new Promise<void>((resolve) => capture.listen(0, "127.0.0.1", () => resolve()));
  const client = tls.connect({
    host: "127.0.0.1",
    port: (capture.address() as net.AddressInfo).port,
    servername,
    ALPNProtocols: alpn,
    rejectUnauthorized: false,
  });
  client.on("error", () => client.destroy());
  try {
    return await got;
  } finally {
    client.destroy();
    capture.close();
  }
}

/// Everything the listener sends back to `bytes` until it closes.
function answerTo(port: number, bytes: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.connect({ host: "127.0.0.1", port }, () => socket.write(bytes));
    const timer = setTimeout(() => socket.destroy(), 3000);
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    socket.on("error", reject);
  });
}

/// One HTTP/1.1 request over TLS (offering `alpn`, none by default); the answer and the client's own port.
function httpsGet(
  port: number,
  path: string,
  servername?: string,
  alpn?: string[],
): Promise<{ status: number; body: string; localPort: number }> {
  return new Promise((resolve, reject) => {
    let localPort = 0;
    let text = "";
    const socket = tls.connect({ host: "127.0.0.1", port, servername, rejectUnauthorized: false, ALPNProtocols: alpn }, () => {
      localPort = socket.localPort ?? 0;
      socket.write(`GET ${path} HTTP/1.1\r\nHost: work.test\r\nConnection: close\r\n\r\n`);
    });
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      text += chunk;
    });
    socket.on("end", () => {
      const [head = "", ...rest] = text.split("\r\n\r\n");
      const status = Number(head.split(" ")[1]);
      let body = rest.join("\r\n\r\n");
      if (/transfer-encoding: chunked/i.test(head)) body = unchunk(body);
      resolve({ status, body, localPort });
    });
    socket.on("error", reject);
  });
}

function unchunk(body: string): string {
  let out = "";
  let rest = body;
  for (;;) {
    const line = rest.indexOf("\r\n");
    if (line < 0) return out;
    const size = Number.parseInt(rest.slice(0, line), 16);
    if (!(size > 0)) return out;
    out += rest.slice(line + 2, line + 2 + size);
    rest = rest.slice(line + 2 + size + 2);
  }
}

/// What the event streams of [`peerApp`] saw: streams started, request signals aborted, bodies cancelled.
const events = { started: 0, aborted: 0, cancelled: 0 };

/// An app that answers what it knows of the request's peer.
function peerApp(): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/peer", (c) => {
    const env = c.env as ServeEnv;
    return c.json({
      peer: env.peer,
      requestIP: env.requestIP(c.req.raw),
      connInfo: getConnInfo(c).remote,
      timeout: typeof env.timeout,
      sameServer: env.server === env,
      httpVersion: env.httpVersion,
      host: c.req.header("host") ?? null,
      url: c.req.url,
    });
  });
  // A long-lived event stream: one event now, then nothing until the client goes away.
  app.get("/events", (c) => {
    events.started += 1;
    c.req.raw.signal.addEventListener("abort", () => {
      events.aborted += 1;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: hello\n\n"));
      },
      cancel() {
        events.cancelled += 1;
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  app.post("/echo", async (c) => c.text(`${c.req.method} ${(await c.req.text()).length}`));
  app.get("/cookies", () => {
    const headers = new Headers({ "content-type": "text/plain", connection: "keep-alive", "keep-alive": "timeout=5" });
    headers.append("set-cookie", "a=1; Path=/");
    headers.append("set-cookie", "b=2; Path=/");
    return new Response("two cookies", { headers });
  });
  app.get("/slow", async (c) => {
    await Bun.sleep(300);
    return c.text("done");
  });
  app.get(
    "/ws",
    upgradeWebSocket(() => ({
      onMessage(event, ws) {
        ws.send(`echo ${String(event.data)}`);
      },
    })),
  );
  return app;
}

/// What a service host's port answers in these tests: the service's name.
function portApp(service: string): App {
  const app = new Hono<OmzEnv>();
  app.all("*", (c) => c.text(service));
  return app;
}

/// A service port app that bridges WebSockets to an upstream, as setup's `portApp` does.
function bridgeApp(upstreamPort: number): (service: string) => App {
  return () => {
    const app = new Hono<OmzEnv>();
    app.get(
      "*",
      upgradeWebSocket(() => {
        let upstream: WebSocket | undefined;
        const waiting: string[] = [];
        return {
          onOpen(_event, ws) {
            upstream = new WebSocket(`ws://127.0.0.1:${upstreamPort}/`);
            upstream.addEventListener("open", () => {
              for (const message of waiting.splice(0)) upstream?.send(message);
            });
            upstream.addEventListener("message", (event) => ws.send(String(event.data)));
          },
          onMessage(event) {
            const message = String(event.data);
            if (upstream?.readyState === WebSocket.OPEN) upstream.send(message);
            else waiting.push(message);
          },
          onClose() {
            upstream?.close();
          },
        };
      }),
    );
    return app;
  };
}

/// A port nothing listens on right now.
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/// Whether something accepts TCP connections on `port`.
function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}

async function eventually(check: () => Promise<boolean>, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await Bun.sleep(25);
  }
  return check();
}

/// Starts `app` on a free loopback port; answers the port, the handle and the running listener.
async function start(
  app: App,
  tlsConfig?: Tls,
  upgradeHeaders?: () => Record<string, string>,
): Promise<{ port: number; handle: Handle; served: Promise<void> }> {
  const handle = new Handle();
  const served = serveOn(SocketAddr.of("127.0.0.1", 0), app, { handle, tls: tlsConfig, upgradeHeaders });
  const addr = await Promise.race([handle.listening(), served.then(() => Promise.reject(new Error("ended")))]);
  return { port: addr.port, handle, served };
}

describe("tls listener", () => {
  test("SNI picks the certificate of the name, else the pinned one", async () => {
    const resolver = tableOf(["work.test", "other.test"]);
    const { port, handle, served } = await start(peerApp(), tlsOf(resolver));
    try {
      expect((await handshake(port)).cn).toBe("pinned.test");
      expect((await handshake(port, "work.test")).cn).toBe("work.test");
      expect((await handshake(port, "other.test")).cn).toBe("other.test");
      expect((await handshake(port, "unknown.test")).cn).toBe("pinned.test");
      // rustls lowercases the name; Bun's own SNI match would not.
      expect((await handshake(port, "WORK.Test")).cn).toBe("work.test");
      // An uploaded certificate covers its wildcard's names, one label deep.
      resolver.change(["work.test"], { names: ["*.parent.test"], pair: pem("other.test") });
      expect((await handshake(port, "a.parent.test")).cn).toBe("other.test");
      expect((await handshake(port, "A.Parent.Test")).cn).toBe("other.test");
      expect((await handshake(port, "x.a.parent.test")).cn).toBe("pinned.test");
      expect((await handshake(port, "work.test")).cn).toBe("work.test");
    } finally {
      handle.gracefulShutdown(1000);
      await served;
    }
    expect(resolver.listenerCount()).toBe(0);
  });

  test("hellos rustls refuses get its fatal alerts", async () => {
    const resolver = tableOf(["work.test"]);
    const { port, handle, served } = await start(peerApp(), tlsOf(resolver));
    try {
      expect(await answerTo(port, await helloBytes("bad..name"))).toEqual(Buffer.from(ILLEGAL_PARAMETER_ALERT));
      expect(await answerTo(port, await helloBytes("bad..name", [ACME]))).toEqual(Buffer.from(ILLEGAL_PARAMETER_ALERT));
      // A challenge for a name without an ACME task.
      expect(await answerTo(port, await helloBytes("other.test", [ACME]))).toEqual(Buffer.from(ACCESS_DENIED_ALERT));
      expect((await httpsGet(port, "/peer", "work.test")).status).toBe(200);
    } finally {
      handle.gracefulShutdown(1000);
      await served;
    }
  });

  test("a client without SNI gets the pinned certificate, as the updater's health probe", async () => {
    const resolver = tableOf(["work.test"]);
    const { port, handle, served } = await start(peerApp(), tlsOf(resolver));
    try {
      const plain = await new Promise<string>((resolve, reject) => {
        const socket = tls.connect({ host: "127.0.0.1", port, servername: "", rejectUnauthorized: false }, () => {
          resolve(String(socket.getPeerCertificate().subject?.CN ?? ""));
          socket.end();
        });
        socket.on("error", reject);
      });
      expect(plain).toBe("pinned.test");
      expect(resolver.hellos.at(-1)?.serverName).toBeUndefined();
      const health = await fetch(`https://127.0.0.1:${port}/peer`, { tls: { rejectUnauthorized: false } });
      expect(health.status).toBe(200);
    } finally {
      handle.gracefulShutdown(1000);
      await served;
    }
  });

  test("passes a TLS client on to the loopback server with its real peer", async () => {
    const resolver = tableOf(["work.test"]);
    const { port, handle, served } = await start(peerApp(), tlsOf(resolver));
    try {
      const answer = await httpsGet(port, "/peer", "work.test");
      expect(answer.status).toBe(200);
      const body = JSON.parse(answer.body) as {
        peer: { address: string; port: number };
        requestIP: { address: string; port: number; family: string };
        connInfo: { address: string; port: number };
        timeout: string;
        sameServer: boolean;
      };
      expect(body.peer).toEqual({ address: "127.0.0.1", port: answer.localPort });
      expect(body.requestIP).toEqual({ address: "127.0.0.1", port: answer.localPort, family: "IPv4" });
      expect(body.connInfo.port).toBe(answer.localPort);
      expect(body.timeout).toBe("function");
      expect(body.sameServer).toBe(true);
      expect(resolver.challenges).toEqual([]);
    } finally {
      handle.gracefulShutdown(1000);
      await served;
    }
  });

  test("hands acme-tls/1 hellos to the resolver", async () => {
    const resolver = tableOf(["work.test"]);
    const { port, handle, served } = await start(peerApp(), tlsOf(resolver));
    try {
      const answered = await handshake(port, "work.test", ["acme-tls/1"]);
      expect(answered).toEqual({ cn: "acme.test", alpn: "acme-tls/1" });
      expect(resolver.challenges).toEqual([{ serverName: "work.test", alpn: ["acme-tls/1"] }]);
      // Other connections still get the server.
      expect((await httpsGet(port, "/peer", "work.test")).status).toBe(200);
    } finally {
      handle.gracefulShutdown(1000);
      await served;
    }
  });

  test("a hello in small pieces is read whole before deciding", async () => {
    const resolver = tableOf(["work.test"]);
    const { port, handle, served } = await start(peerApp(), tlsOf(resolver));
    try {
      // A slow front: forward the client's bytes one at a time.
      const relay = net.createServer((client) => {
        const upstream = net.connect({ host: "127.0.0.1", port });
        upstream.setNoDelay(true);
        client.on("data", (chunk: Buffer) => {
          client.pause();
          void (async () => {
            for (const byte of chunk) {
              upstream.write(Buffer.from([byte]));
              await Bun.sleep(0);
            }
            client.resume();
          })();
        });
        upstream.pipe(client);
        client.on("close", () => upstream.destroy());
        upstream.on("close", () => client.destroy());
        client.on("error", () => upstream.destroy());
        upstream.on("error", () => client.destroy());
      });
      await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", () => resolve()));
      const relayPort = (relay.address() as net.AddressInfo).port;
      try {
        expect(await handshake(relayPort, "work.test", ["acme-tls/1"])).toEqual({ cn: "acme.test", alpn: "acme-tls/1" });
        expect((await handshake(relayPort, "work.test")).cn).toBe("work.test");
      } finally {
        relay.close();
      }
    } finally {
      handle.gracefulShutdown(1000);
      await served;
    }
  });

  test("new certificates apply to new connections", async () => {
    const resolver = tableOf([]);
    const { port, handle, served } = await start(peerApp(), tlsOf(resolver));
    try {
      expect((await handshake(port, "work.test")).cn).toBe("pinned.test");
      resolver.change(["work.test"]);
      expect((await handshake(port, "work.test")).cn).toBe("work.test");
      expect((await httpsGet(port, "/peer", "work.test")).status).toBe(200);
      resolver.change([]);
      expect((await handshake(port, "work.test")).cn).toBe("pinned.test");
    } finally {
      handle.gracefulShutdown(1000);
      await served;
    }
  });

  test("WebSockets work through the listener", async () => {
    const resolver = tableOf([]);
    const { port, handle, served } = await start(peerApp(), tlsOf(resolver));
    try {
      const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { tls: { rejectUnauthorized: false } } as unknown as string[]);
      const reply = await new Promise<string>((resolve, reject) => {
        ws.addEventListener("open", () => ws.send("hi"));
        ws.addEventListener("message", (event) => resolve(String(event.data)));
        ws.addEventListener("error", () => reject(new Error("websocket failed")));
      });
      expect(reply).toBe("echo hi");
      ws.close();
    } finally {
      handle.gracefulShutdown(1000);
      await served;
    }
  });

  test("a graceful shutdown lets the open request finish and refuses new connections", async () => {
    const resolver = tableOf([]);
    const { port, handle, served } = await start(peerApp(), tlsOf(resolver));
    const slow = httpsGet(port, "/slow");
    await Bun.sleep(100);
    handle.gracefulShutdown(5000);
    expect((await slow).body).toBe("done");
    await served;
    expect(await accepts(port)).toBe(false);
  });
});

describe("plain listener", () => {
  test("serves with the real peer until the handle shuts it down", async () => {
    const { port, handle, served } = await start(peerApp());
    const answer = await fetch(`http://127.0.0.1:${port}/peer`);
    const body = (await answer.json()) as { peer: { address: string; port: number }; timeout: string };
    expect(body.peer.address).toBe("127.0.0.1");
    expect(body.peer.port).toBeGreaterThan(0);
    expect(body.timeout).toBe("function");
    const slow = fetch(`http://127.0.0.1:${port}/slow`).then((r) => r.text());
    await Bun.sleep(100);
    handle.gracefulShutdown(5000);
    expect(await slow).toBe("done");
    await served;
    expect(await accepts(port)).toBe(false);
  });

  test("a listener started after the shutdown stops at once", async () => {
    const handle = new Handle();
    handle.gracefulShutdown(1000);
    await serveOn(SocketAddr.of("127.0.0.1", 0), peerApp(), { handle });
  });

  test("a taken port is an error", async () => {
    const { port, handle, served } = await start(peerApp());
    try {
      let failure: unknown;
      try {
        await serveOn(SocketAddr.of("127.0.0.1", port), peerApp());
      } catch (error) {
        failure = error;
      }
      expect((failure as { code?: unknown }).code).toBe("EADDRINUSE");
      let tlsFailure: unknown;
      try {
        await serveOn(SocketAddr.of("127.0.0.1", port), peerApp(), { tls: tlsOf(tableOf([])) });
      } catch (error) {
        tlsFailure = error;
      }
      expect((tlsFailure as { code?: unknown }).code).toBe("EADDRINUSE");
    } finally {
      handle.gracefulShutdown(1000);
      await served;
    }
  });
});

describe("layered", () => {
  test("the layer sees each request first, with the peer, and the app answers the rest", async () => {
    const inner = new Hono<OmzEnv>();
    inner.get("/inner", (c) => c.json({ peer: (c.env as ServeEnv).peer?.address ?? null }));
    const app = layered(inner, async (c, next) => {
      if (c.req.path === "/front") return c.text(`front ${c.get("peer")?.address ?? "none"}`);
      await next();
      c.header("x-layer", "1");
    });
    const { port, handle, served } = await start(app);
    try {
      const front = await fetch(`http://127.0.0.1:${port}/front`);
      expect(await front.text()).toBe("front 127.0.0.1");
      const passed = await fetch(`http://127.0.0.1:${port}/inner`);
      expect(passed.headers.get("x-layer")).toBe("1");
      expect(await passed.json()).toEqual({ peer: "127.0.0.1" });
      const head = await fetch(`http://127.0.0.1:${port}/inner`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("x-layer")).toBe("1");
    } finally {
      handle.gracefulShutdown(1000);
      await served;
    }
  });
});

/// A router that stamps its version on every answer, as the server's router does.
function stampedRouter(): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.use("*", async (c, next) => {
    await next();
    c.header("x-omz-version", "9.9.9");
  });
  app.get("/healthz", (c) => c.json({ ok: true }));
  return app;
}

/// Setup's front sends service-host requests to their service app.
/// Other requests pass to the router and receive the public URL.
const front: MiddlewareHandler<OmzEnv> = async (c, next) => {
  if (c.req.header("host")?.startsWith("wiki.") === true) return new Response("from the service");
  await next();
  c.header("x-omz-public-url", "https://work.test");
};

describe("headers of the main router only", () => {
  test("proxied and service port answers carry neither header, router answers both", async () => {
    const resolver = tableOf([]);
    const { port, handle, served } = await start(layered(stampedRouter(), front), tlsOf(resolver));
    const servicePort = await freePort();
    const listening: Listeners = new Map();
    try {
      const normal = await fetch(`https://127.0.0.1:${port}/healthz`, { tls: { rejectUnauthorized: false } });
      expect(normal.headers.get("x-omz-version")).toBe("9.9.9");
      expect(normal.headers.get("x-omz-public-url")).toBe("https://work.test");
      const proxied = await fetch(`https://127.0.0.1:${port}/healthz`, {
        headers: { host: "wiki.work.test" },
        tls: { rejectUnauthorized: false },
      });
      expect(await proxied.text()).toBe("from the service");
      expect(proxied.headers.get("x-omz-version")).toBeNull();
      expect(proxied.headers.get("x-omz-public-url")).toBeNull();
      syncPorts([{ service: "wiki", port: servicePort }], listening, portApp, tlsOf(resolver), "127.0.0.1");
      expect(await eventually(() => accepts(servicePort))).toBe(true);
      const dedicated = await fetch(`https://127.0.0.1:${servicePort}/healthz`, { tls: { rejectUnauthorized: false } });
      expect(await dedicated.text()).toBe("wiki");
      expect(dedicated.headers.get("x-omz-version")).toBeNull();
      expect(dedicated.headers.get("x-omz-public-url")).toBeNull();
    } finally {
      for (const [, serviceHandle] of listening.values()) serviceHandle.gracefulShutdown(1000);
      handle.gracefulShutdown(1000);
      await served;
    }
  });
});

/// The head of the answer to a WebSocket upgrade of `path`, over TLS.
function upgradeHead(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: work.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
      );
    });
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      text += chunk;
      const end = text.indexOf("\r\n\r\n");
      if (end >= 0) {
        resolve(text.slice(0, end).toLowerCase());
        socket.destroy();
      }
    });
    socket.on("error", reject);
  });
}

/// What the main listener's env adds to a `101` in these tests.
function publicUrlHeaders(): Record<string, string> {
  return { "x-omz-public-url": "https://work.test" };
}

describe("101 headers", () => {
  test("the main listener's 101 carries the front's public URL, others only the version", async () => {
    const resolver = tableOf([]);
    const main = await start(layered(peerApp(), front), tlsOf(resolver), publicUrlHeaders);
    const other = await start(peerApp(), tlsOf(resolver));
    try {
      const mainHead = await upgradeHead(main.port, "/ws");
      expect(mainHead).toStartWith("http/1.1 101");
      expect(mainHead).toContain("x-omz-public-url: https://work.test");
      expect(mainHead).toContain("x-omz-version: ");
      const otherHead = await upgradeHead(other.port, "/ws");
      expect(otherHead).toStartWith("http/1.1 101");
      expect(otherHead).not.toContain("x-omz-public-url");
      expect(otherHead).toContain("x-omz-version: ");
    } finally {
      main.handle.gracefulShutdown(1000);
      other.handle.gracefulShutdown(1000);
      await Promise.all([main.served, other.served]);
    }
  });
});

describe("quiet connections", () => {
  test(
    "stay open past 15 s: an idle keep-alive connection, a slow answer and an event stream",
    async () => {
      const app = new Hono<OmzEnv>();
      app.get("/quiet", async (c) => {
        await Bun.sleep(16_000);
        return c.text("late");
      });
      app.get("/events", () => {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("data: a\n\n"));
            await Bun.sleep(16_000);
            controller.enqueue(new TextEncoder().encode("data: b\n\n"));
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      });
      app.get("/", (c) => c.text("ok"));
      const plain = await start(app);
      const secure = await start(app, tlsOf(tableOf([])));
      try {
        // A keep-alive connection that asks again after 16 quiet seconds.
        const keepAlive = new Promise<number>((resolve, reject) => {
          const socket = net.connect({ host: "127.0.0.1", port: plain.port }, () => {
            socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
            setTimeout(() => socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"), 16_000);
          });
          let text = "";
          socket.setEncoding("utf8");
          socket.on("data", (chunk: string) => {
            text += chunk;
          });
          socket.on("end", () => resolve(text.split("HTTP/1.1 200").length - 1));
          socket.on("error", reject);
        });
        const quietPlain = fetch(`http://127.0.0.1:${plain.port}/quiet`).then((r) => r.text());
        const quietTls = httpsGet(secure.port, "/quiet").then((r) => r.body);
        const stream = fetch(`https://127.0.0.1:${secure.port}/events`, { tls: { rejectUnauthorized: false } }).then(
          (r) => r.text(),
        );
        // The same over HTTP/2: a quiet stream and a quiet answer on one connection.
        const session = await h2Connect(secure.port);
        const h2Stream = h2Request(session, "/events", { ms: 30_000 });
        const h2Quiet = h2Request(session, "/quiet", { ms: 30_000 });
        expect(await keepAlive).toBe(2);
        expect(await quietPlain).toBe("late");
        expect(await quietTls).toBe("late");
        expect(await stream).toBe("data: a\n\ndata: b\n\n");
        expect((await h2Stream).body).toBe("data: a\n\ndata: b\n\n");
        expect((await h2Quiet).body).toBe("late");
        session.close();
      } finally {
        plain.handle.gracefulShutdown(1000);
        secure.handle.gracefulShutdown(1000);
        await Promise.all([plain.served, secure.served]);
      }
    },
    40_000,
  );
});

describe("domain and service host ports", () => {
  test("the domain's port is open exactly while there is a domain", async () => {
    const port = await freePort();
    const domain = new Watch<string | undefined>(undefined);
    const stopping = new Watch(false);
    const resolver = tableOf(["work.test"]);
    const running = serveDomain(domain, peerApp(), tlsOf(resolver), stopping, { addr: SocketAddr.of("127.0.0.1", port) });
    await Bun.sleep(50);
    expect(await accepts(port)).toBe(false);
    domain.send("work.test");
    expect(await eventually(() => accepts(port))).toBe(true);
    expect((await handshake(port, "work.test")).cn).toBe("work.test");
    domain.send(undefined);
    expect(await eventually(async () => !(await accepts(port)))).toBe(true);
    domain.send("work.test");
    expect(await eventually(() => accepts(port))).toBe(true);
    stopping.send(true);
    await running;
    expect(await accepts(port)).toBe(false);
  });

  test("service host ports follow the registry", async () => {
    const [first, second] = [await freePort(), await freePort()];
    const entries = new Watch<readonly HostEntry[]>([{ service: "wiki", port: first }]);
    const stopping = new Watch(false);
    const resolver = tableOf([]);
    const running = serveHostnames(entries, portApp, tlsOf(resolver), stopping, { host: "127.0.0.1" });
    expect(await eventually(() => accepts(first))).toBe(true);
    expect((await httpsGet(first, "/")).body).toBe("wiki");
    entries.send([{ service: "wiki", port: second }]);
    expect(await eventually(async () => !(await accepts(first)))).toBe(true);
    expect(await eventually(() => accepts(second))).toBe(true);
    expect((await httpsGet(second, "/")).body).toBe("wiki");
    stopping.send(true);
    await running;
    expect(await eventually(async () => !(await accepts(second)))).toBe(true);
  });

  test("a WebSocket upgrade through a service port reaches its upstream", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, server) {
        return server.upgrade(request, { data: undefined }) ? undefined : new Response("no upgrade", { status: 400 });
      },
      websocket: {
        message(ws, message) {
          ws.send(`upstream ${String(message)}`);
        },
      },
    });
    const servicePort = await freePort();
    const listening: Listeners = new Map();
    try {
      syncPorts([{ service: "chat", port: servicePort }], listening, bridgeApp(upstream.port ?? 0), tlsOf(tableOf([])), "127.0.0.1");
      expect(await eventually(() => accepts(servicePort))).toBe(true);
      const ws = new WebSocket(`wss://127.0.0.1:${servicePort}/socket`, {
        tls: { rejectUnauthorized: false },
      } as unknown as string[]);
      const reply = await new Promise<string>((resolve, reject) => {
        ws.addEventListener("open", () => ws.send("hi"));
        ws.addEventListener("message", (event) => resolve(String(event.data)));
        ws.addEventListener("error", () => reject(new Error("websocket failed")));
      });
      expect(reply).toBe("upstream hi");
      ws.close();
    } finally {
      for (const [, handle] of listening.values()) handle.gracefulShutdown(1000);
      await upstream.stop(true);
    }
  });

  test("sync_ports keeps unchanged ports and replaces moved ones", async () => {
    const [first, second] = [await freePort(), await freePort()];
    const listening: Listeners = new Map();
    const tlsConfig = tlsOf(tableOf([]));
    syncPorts([{ service: "a", port: first }], listening, portApp, tlsConfig, "127.0.0.1");
    const kept = listening.get("a");
    syncPorts([{ service: "a", port: first }], listening, portApp, tlsConfig, "127.0.0.1");
    expect(listening.get("a")).toBe(kept as [number, Handle]);
    syncPorts([{ service: "b", port: second }], listening, portApp, tlsConfig, "127.0.0.1");
    expect([...listening.keys()]).toEqual(["b"]);
    expect(listening.get("b")?.[0]).toBe(second);
    expect(await eventually(() => accepts(second))).toBe(true);
    expect(await eventually(async () => !(await accepts(first)))).toBe(true);
    for (const [, handle] of listening.values()) handle.gracefulShutdown(1000);
    expect(await eventually(async () => !(await accepts(second)))).toBe(true);
  });
});

describe("drain", () => {
  test("the trigger drains the handle's listeners and flips the flag", async () => {
    const { promise: trigger, resolve: fire } = Promise.withResolvers<void>();
    const { handle, stopping } = drainOn(trigger);
    const served = serveOn(SocketAddr.of("127.0.0.1", 0), peerApp(), { handle });
    const addr = await handle.listening();
    expect(await accepts(addr.port)).toBe(true);
    expect(stopping.get()).toBe(false);
    fire();
    await served;
    expect(stopping.get()).toBe(true);
    expect(await accepts(addr.port)).toBe(false);
  });
});

/// [`peerApp`] plus a WebSocket and an event stream that start 200 ms after their request.
function drainApp(): Hono<OmzEnv> {
  const app = peerApp();
  app.get("/late-ws", async (c, next) => {
    await Bun.sleep(200);
    return upgradeWebSocket(() => ({}))(c, next);
  });
  app.get("/late-events", async (c) => {
    await Bun.sleep(200);
    return c.newResponse(new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new TextEncoder().encode("data: late\n\n")) }), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  return app;
}

/// [`drainApp`] that keeps its `/held` WebSockets in `held`.
/// Its `/slower` request takes 300 ms and notes in `seen` when it answers.
function heldApp(held: Set<WSContext>, seen: string[]): Hono<OmzEnv> {
  const app = drainApp();
  app.get(
    "/held",
    upgradeWebSocket(() => ({
      onOpen(_event, ws) {
        held.add(ws);
      },
    })),
  );
  app.get("/slower", async (c) => {
    await Bun.sleep(300);
    seen.push("request answered");
    return c.text("done");
  });
  return app;
}

/// How a client saw its WebSocket end, and when.
interface Closed {
  code: number;
  reason: string;
  wasClean: boolean;
}

/// A WebSocket to `path` on the listener at `port`, once open, with its close to come.
/// `messages` collects what the server sends. `closedAt` is the `performance.now()` of the close.
async function openSocket(
  port: number,
  path: string,
  secure: boolean,
): Promise<{ closed: Promise<Closed>; messages: string[]; closedAt: () => number }> {
  const url = `${secure ? "wss" : "ws"}://127.0.0.1:${port}${path}`;
  const ws = new WebSocket(url, { tls: { rejectUnauthorized: false } } as unknown as string[]);
  const messages: string[] = [];
  let closedAt = Number.NaN;
  ws.addEventListener("message", (event) => messages.push(String(event.data)));
  const closed = new Promise<Closed>((resolve) => {
    ws.addEventListener("close", (event) => {
      closedAt = performance.now();
      resolve({ code: event.code, reason: event.reason, wasClean: event.wasClean });
    });
  });
  await bounded(
    new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("websocket failed")));
    }),
    `the WebSocket ${path}`,
  );
  return { closed, messages, closedAt: () => closedAt };
}

/// An HTTP/1.1 event stream from the listener at `port`, over TLS when `secure`, once its first event has arrived.
/// `ended` resolves with whether the answer ended cleanly by [`whole`], not cut.
async function h1Events(port: number, path: string, secure: boolean): Promise<{ ended: Promise<boolean> }> {
  let text = "";
  const request = `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`;
  const socket = secure
    ? tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] }, () => socket.write(request))
    : net.connect({ host: "127.0.0.1", port }, () => socket.write(request));
  socket.setEncoding("utf8");
  socket.on("error", () => socket.destroy());
  const first = new Promise<void>((resolve) => {
    socket.on("data", (chunk: string) => {
      text += chunk;
      if (text.includes("\r\n\r\n")) resolve();
    });
  });
  const ended = new Promise<boolean>((resolve) => socket.once("close", () => resolve(whole(text))));
  await bounded(first, `the first event of ${path}`);
  return { ended };
}

/// Whether the HTTP/1.1 answer `text` arrived whole: up to its last chunk, or with as many bytes as its length says.
function whole(text: string): boolean {
  const split = text.indexOf("\r\n\r\n");
  const head = text.slice(0, split);
  const length = /^content-length: *(\d+)$/im.exec(head)?.[1];
  if (length !== undefined) return Buffer.byteLength(text.slice(split + 4)) === Number(length);
  return /^transfer-encoding: chunked$/im.test(head) && text.endsWith("\r\n0\r\n\r\n");
}

describe("the server's drain", () => {
  test("ends event streams at once, lets an open request finish, runs the hooks, then closes WebSockets with 1001", async () => {
    const held = new Set<WSContext>();
    const seen: string[] = [];
    let hookEnded = Number.NaN;
    const { promise: trigger, resolve: fire } = Promise.withResolvers<void>();
    const { handle } = drainOn(trigger);
    handle.beforeSocketsClose(async () => {
      seen.push("hook");
      for (const ws of held) ws.send("final count");
      await Bun.sleep(100);
      hookEnded = performance.now();
    });
    const served = serveOn(SocketAddr.of("127.0.0.1", 0), heldApp(held, seen), { handle, tls: tlsOf(tableOf([])) });
    const { port } = await handle.listening();
    const socket = await openSocket(port, "/held", true);
    const h1 = await h1Events(port, "/events", true);
    const session = await h2Connect(port);
    const h2 = await h2Events(session);
    const h2Ended = new Promise<boolean>((resolve) => {
      h2.resume();
      h2.once("close", () => resolve(h2.rstCode === http2.constants.NGHTTP2_NO_ERROR));
    });
    const slow = httpsGet(port, "/slower");
    await Bun.sleep(50);
    const started = performance.now();
    const took = (work: Promise<unknown>): Promise<number> => work.then(() => performance.now() - started);
    const streamsEnded = took(Promise.all([h1.ended, h2Ended]));
    fire();
    expect(await bounded(h1.ended, "the HTTP/1.1 event stream's end")).toBe(true);
    expect(await bounded(h2Ended, "the HTTP/2 event stream's end")).toBe(true);
    expect(await streamsEnded).toBeLessThan(150);
    expect((await bounded(slow, "the slow request")).body).toBe("done");
    expect(await bounded(socket.closed, "the WebSocket's close")).toEqual({ code: 1001, reason: "server shutting down", wasClean: true });
    // The socket stayed open through the request and the hook, and carried what the hook sent.
    expect(seen).toEqual(["request answered", "hook"]);
    expect(socket.messages).toEqual(["final count"]);
    expect(socket.closedAt()).toBeGreaterThanOrEqual(hookEnded);
    await bounded(served, "the drain");
    // The slow request takes 300 ms and was 50 ms in when the drain began. The hook takes 100 ms.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(await accepts(port)).toBe(false);
    session.destroy();
  });

  test("hooks share what is left of the grace: one that fails does not stop the next, one that never ends is cut", async () => {
    const ran: string[] = [];
    const handle = new Handle();
    handle.beforeSocketsClose(() => {
      ran.push("fails");
      return Promise.reject(new Error("a hook failed"));
    });
    handle.beforeSocketsClose(() => {
      ran.push("never ends");
      return Promise.withResolvers<void>().promise;
    });
    handle.beforeSocketsClose(async () => {
      ran.push("last");
    });
    const served = serveOn(SocketAddr.of("127.0.0.1", 0), drainApp(), { handle });
    const { port } = await handle.listening();
    const socket = await openSocket(port, "/ws", false);
    const started = performance.now();
    handle.drain(300);
    expect((await bounded(socket.closed, "the WebSocket's close")).code).toBe(1001);
    expect(socket.closedAt() - started).toBeGreaterThanOrEqual(250);
    expect(ran).toEqual(["fails", "never ends", "last"]);
    await bounded(served, "the drain");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a listener started after the drain began drains at once", async () => {
    const handle = new Handle();
    handle.drain(3000);
    const started = performance.now();
    await bounded(serveOn(SocketAddr.of("127.0.0.1", 0), peerApp(), { handle }), "the late listener");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("when the server's handle shuts down without a drain, a port that follows it closes its WebSockets at once", async () => {
    const main = new Handle();
    const follower = new Handle(main);
    const served = serveOn(SocketAddr.of("127.0.0.1", 0), drainApp(), { handle: follower });
    const { port } = await follower.listening();
    const socket = await openSocket(port, "/ws", false);
    const started = performance.now();
    follower.drain(3000);
    main.shutdown();
    expect((await bounded(socket.closed, "the WebSocket's close")).code).toBe(1001);
    await bounded(served, "the drain");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("the domain's port and the service host ports follow the server's handle", async () => {
    const [domainPort, servicePort] = [await freePort(), await freePort()];
    const domain = new Watch<string | undefined>("work.test");
    const entries = new Watch<readonly HostEntry[]>([{ service: "wiki", port: servicePort }]);
    const resolver = tableOf(["work.test"]);
    const held = new Set<WSContext>();
    const seen: string[] = [];
    let hookEnded = Number.NaN;
    const { promise: trigger, resolve: fire } = Promise.withResolvers<void>();
    const { handle, stopping } = drainOn(trigger);
    handle.beforeSocketsClose(async () => {
      seen.push("hook");
      for (const ws of held) ws.send("final count");
      await Bun.sleep(50);
      hookEnded = performance.now();
    });
    const app = heldApp(held, seen);
    const served = serveOn(SocketAddr.of("127.0.0.1", 0), drainApp(), { handle });
    const onDomain = serveDomain(domain, app, tlsOf(resolver), stopping, { addr: SocketAddr.of("127.0.0.1", domainPort), main: handle });
    const onPorts = serveHostnames(entries, () => app, tlsOf(resolver), stopping, { host: "127.0.0.1", main: handle });
    await handle.listening();
    expect(await eventually(() => accepts(domainPort))).toBe(true);
    expect(await eventually(() => accepts(servicePort))).toBe(true);
    const sockets = await Promise.all([openSocket(domainPort, "/held", true), openSocket(servicePort, "/held", true)]);
    const slow = httpsGet(servicePort, "/slower");
    await Bun.sleep(50);
    const started = performance.now();
    fire();
    // The server's hook waits for the request on the service port. Then both ports' sockets get its message and close.
    expect((await bounded(slow, "the slow request")).body).toBe("done");
    for (const socket of sockets) {
      expect((await bounded(socket.closed, "a WebSocket's close")).code).toBe(1001);
      expect(socket.messages).toEqual(["final count"]);
      expect(socket.closedAt()).toBeGreaterThanOrEqual(hookEnded);
    }
    expect(seen).toEqual(["request answered", "hook"]);
    await bounded(Promise.all([served, onDomain, onPorts]), "the drain");
    expect(await eventually(async () => !(await accepts(domainPort)) && !(await accepts(servicePort)), 1000)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  test("with no request in flight it ends in well under a second, over TLS and plain HTTP", async () => {
    for (const secure of [true, false]) {
      const { promise: trigger, resolve: fire } = Promise.withResolvers<void>();
      const { handle } = drainOn(trigger);
      const served = serveOn(SocketAddr.of("127.0.0.1", 0), drainApp(), { handle, tls: secure ? tlsOf(tableOf([])) : undefined });
      const { port } = await handle.listening();
      const sockets = await Promise.all([openSocket(port, "/ws", secure), openSocket(port, "/ws", secure)]);
      const streams = await Promise.all([h1Events(port, "/events", secure), h1Events(port, "/events", secure)]);
      const started = performance.now();
      fire();
      await bounded(served, "the drain");
      const took = performance.now() - started;
      for (const { closed } of sockets) expect((await bounded(closed, "a WebSocket's close")).code).toBe(1001);
      expect(await bounded(Promise.all(streams.map((stream) => stream.ended)), "the event streams' end")).toEqual([true, true]);
      expect(took).toBeLessThan(500);
    }
  });

  test("a WebSocket or an event stream whose request was in flight when the drain began ends as it starts", async () => {
    const { promise: trigger, resolve: fire } = Promise.withResolvers<void>();
    const { handle } = drainOn(trigger);
    const served = serveOn(SocketAddr.of("127.0.0.1", 0), drainApp(), { handle, tls: tlsOf(tableOf([])) });
    const { port } = await handle.listening();
    const ws = new WebSocket(`wss://127.0.0.1:${port}/late-ws`, { tls: { rejectUnauthorized: false } } as unknown as string[]);
    let opened = false;
    ws.addEventListener("open", () => {
      opened = true;
    });
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)));
    const late = h1Events(port, "/late-events", true);
    await Bun.sleep(50);
    const started = performance.now();
    fire();
    expect(await bounded(closed, "the late WebSocket's close")).toBe(1001);
    expect(opened).toBe(true);
    expect(await bounded((await late).ended, "the late event stream's end")).toBe(true);
    await bounded(served, "the drain");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("reaches the domain's port and the service host ports, through the flag", async () => {
    const [domainPort, servicePort] = [await freePort(), await freePort()];
    const domain = new Watch<string | undefined>("work.test");
    const entries = new Watch<readonly HostEntry[]>([{ service: "wiki", port: servicePort }]);
    const stopping = new Watch(false);
    const resolver = tableOf(["work.test"]);
    const onDomain = serveDomain(domain, drainApp(), tlsOf(resolver), stopping, { addr: SocketAddr.of("127.0.0.1", domainPort) });
    const onPorts = serveHostnames(entries, () => drainApp(), tlsOf(resolver), stopping, { host: "127.0.0.1" });
    expect(await eventually(() => accepts(domainPort))).toBe(true);
    expect(await eventually(() => accepts(servicePort))).toBe(true);
    const sockets = await Promise.all([openSocket(domainPort, "/ws", true), openSocket(servicePort, "/ws", true)]);
    const started = performance.now();
    stopping.send(true);
    for (const { closed } of sockets) expect((await bounded(closed, "a WebSocket's close")).code).toBe(1001);
    await bounded(Promise.all([onDomain, onPorts]), "the drain");
    expect(await eventually(async () => !(await accepts(domainPort)) && !(await accepts(servicePort)), 1000)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe("HTTP/2 on the TLS listeners", () => {
  test("ALPN is picked as rustls picks it, with the server's preference", () => {
    expect(ALPN_PROTOCOLS).toEqual(["h2", "http/1.1", "acme-tls/1"]);
    expect(chooseAlpn([])).toBeUndefined();
    expect(chooseAlpn(["h2", "http/1.1"])).toBe("h2");
    expect(chooseAlpn(["http/1.1", "h2"])).toBe("h2");
    expect(chooseAlpn(["http/1.1"])).toBe("http/1.1");
    expect(chooseAlpn(["foo", "http/1.1"])).toBe("http/1.1");
    expect(chooseAlpn(["acme-tls/1", "foo"])).toBe("acme-tls/1");
    expect(chooseAlpn(["foo"])).toBeNull();
    expect(chooseAlpn(["spdy/3", "h2c"])).toBeNull();
  });

  test("h2 gets HTTP/2, http/1.1 or no ALPN gets HTTP/1.1, no overlap gets rustls' fatal alert, ACME still answers", async () => {
    const resolver = tableOf(["work.test"]);
    const { port, handle, served } = await start(peerApp(), tlsOf(resolver));
    try {
      expect(await bounded(handshake(port, "work.test", ["h2", "http/1.1"]), "h2")).toEqual({ cn: "work.test", alpn: "h2" });
      expect((await bounded(handshake(port, "work.test", ["http/1.1", "h2"]), "h2 last")).alpn).toBe("h2");
      expect((await bounded(handshake(port, "work.test", ["http/1.1"]), "http/1.1")).alpn).toBe("http/1.1");
      expect((await bounded(handshake(port, "work.test", ["foo", "http/1.1"]), "foo, http/1.1")).alpn).toBe("http/1.1");
      expect((await bounded(handshake(port, "work.test", null), "no ALPN")).alpn).toBe(false);
      // No protocol in common: the alert rustls sends (TLS 1.2 bytes; rustls sends TLS 1.3's after its ServerHello).
      for (const offered of [["foo"], ["spdy/3", "h2c"]]) {
        const answer = await bounded(answerTo(port, await helloBytes("work.test", offered)), "no overlap");
        expect(answer).toEqual(Buffer.from(NO_APPLICATION_PROTOCOL_ALERT));
      }
      const refused = await bounded(
        handshake(port, "work.test", ["foo"]).then(
          () => "connected",
          (error: unknown) => String(error),
        ),
        "refused handshake",
      );
      expect(refused).toMatch(/NO_APPLICATION_PROTOCOL/);
      // A certificate is resolved first: a hello no certificate answers gets access_denied, whatever it offers.
      expect(await bounded(answerTo(port, await helloBytes("other.test", [ACME])), "challenge")).toEqual(
        Buffer.from(ACCESS_DENIED_ALERT),
      );
      expect(await bounded(handshake(port, "work.test", [ACME]), "challenge")).toEqual({ cn: "acme.test", alpn: ACME });

      const session = await h2Connect(port, "work.test");
      try {
        const answer = await h2Request(session, "/peer");
        expect(answer.status).toBe(200);
        expect((JSON.parse(answer.body) as { httpVersion: string }).httpVersion).toBe("HTTP/2.0");
      } finally {
        session.close();
      }
      for (const alpn of [["http/1.1"], undefined]) {
        const answer = await bounded(httpsGet(port, "/peer", "work.test", alpn), "HTTP/1.1 /peer");
        expect((JSON.parse(answer.body) as { httpVersion: string }).httpVersion).toBe("HTTP/1.1");
      }
    } finally {
      handle.gracefulShutdown(1000);
      await bounded(served, "shutdown");
    }
  });

  test("an HTTP/2 request sees the real peer, its version and the authority as its host", async () => {
    const { port, handle, served } = await start(peerApp(), tlsOf(tableOf(["work.test"])));
    const session = await h2Connect(port, "work.test");
    try {
      const localPort = session.socket.localPort ?? 0;
      const answer = await h2Request(session, "/peer?x=1");
      expect(answer.status).toBe(200);
      const body = JSON.parse(answer.body) as Record<string, unknown>;
      expect(body["peer"]).toEqual({ address: "127.0.0.1", port: localPort });
      expect(body["requestIP"]).toEqual({ address: "127.0.0.1", port: localPort, family: "IPv4" });
      expect((body["connInfo"] as { port: number }).port).toBe(localPort);
      expect(body["sameServer"]).toBe(true);
      expect(body["httpVersion"]).toBe("HTTP/2.0");
      // The client's :authority (it names the SNI host) becomes the host, as hyper's URI carried it.
      expect(body["host"]).toBe(`work.test:${port}`);
      expect(body["url"]).toBe(`https://work.test:${port}/peer?x=1`);
      const named = JSON.parse((await h2Request(session, "/peer", { headers: { ":authority": "work.test" } })).body) as {
        host: string;
        url: string;
      };
      expect([named.host, named.url]).toEqual(["work.test", "https://work.test/peer"]);
    } finally {
      session.close();
      handle.gracefulShutdown(1000);
      await bounded(served, "shutdown");
    }
  });

  test("ten event streams stay open on one HTTP/2 connection while other requests answer; cancelling reaches the handlers", async () => {
    const { port, handle, served } = await start(peerApp(), tlsOf(tableOf([])));
    const session = await h2Connect(port);
    const before = { ...events };
    try {
      const streams = await Promise.all(Array.from({ length: 10 }, () => h2Events(session)));
      expect(events.started - before.started).toBe(10);
      const peer = await h2Request(session, "/peer");
      expect(peer.status).toBe(200);
      expect((JSON.parse(peer.body) as { peer: { port: number } }).peer.port).toBe(session.socket.localPort ?? 0);
      expect((await h2Request(session, "/echo", { method: "POST", body: "x".repeat(100_000) })).body).toBe("POST 100000");
      expect(events.aborted - before.aborted).toBe(0);
      for (const stream of streams) stream.close(http2.constants.NGHTTP2_CANCEL);
      expect(
        await eventually(
          () => Promise.resolve(events.aborted - before.aborted === 10 && events.cancelled - before.cancelled === 10),
          3000,
        ),
      ).toBe(true);
      // The connection is still good after the cancellations.
      expect((await h2Request(session, "/peer")).status).toBe(200);
    } finally {
      session.close();
      handle.gracefulShutdown(1000);
      await bounded(served, "shutdown");
    }
  });

  test("answers over HTTP/2: each set-cookie apart, no connection headers, a date, HEAD without a body", async () => {
    const { port, handle, served } = await start(peerApp(), tlsOf(tableOf([])));
    const session = await h2Connect(port);
    try {
      const cookies = await h2Request(session, "/cookies");
      expect(cookies.status).toBe(200);
      expect(cookies.headers["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      expect(cookies.headers["connection"]).toBeUndefined();
      expect(cookies.headers["keep-alive"]).toBeUndefined();
      expect(cookies.headers["content-length"]).toBe("11");
      expect(typeof cookies.headers["date"]).toBe("string");
      expect(cookies.body).toBe("two cookies");
      // HEAD answers as over HTTP/1.1, without a body.
      const head = await h2Request(session, "/cookies", { method: "HEAD" });
      const head1 = await bounded(
        fetch(`https://127.0.0.1:${port}/cookies`, { method: "HEAD", tls: { rejectUnauthorized: false } }),
        "HTTP/1.1 HEAD",
      );
      expect([head.status, head.body, head.headers["content-length"]]).toEqual([
        200,
        "",
        head1.headers.get("content-length") ?? undefined,
      ]);
      expect((await h2Request(session, "/nowhere")).status).toBe(404);
    } finally {
      session.close();
      handle.gracefulShutdown(1000);
      await bounded(served, "shutdown");
    }
  });

  test("a WebSocket GET over HTTP/2 gets axum's refusal; WebSockets still upgrade over HTTP/1.1 on the same listener", async () => {
    const { port, handle, served } = await start(peerApp(), tlsOf(tableOf([])));
    const session = await h2Connect(port);
    try {
      const refused = await h2Request(session, "/ws", { headers: { "sec-websocket-version": "13" } });
      expect(refused.status).toBe(405);
      expect(refused.body).toBe("Request method must be `CONNECT`");
      const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { tls: { rejectUnauthorized: false } } as unknown as string[]);
      const reply = await bounded(
        new Promise<string>((resolve, reject) => {
          ws.addEventListener("open", () => ws.send("hi"));
          ws.addEventListener("message", (event) => resolve(String(event.data)));
          ws.addEventListener("error", () => reject(new Error("websocket failed")));
        }),
        "WebSocket echo",
      );
      expect(reply).toBe("echo hi");
      ws.close();
    } finally {
      session.close();
      handle.gracefulShutdown(1000);
      await bounded(served, "shutdown");
    }
  });

  test("a graceful shutdown sends GOAWAY, lets the open HTTP/2 request finish and refuses new connections", async () => {
    const { port, handle, served } = await start(peerApp(), tlsOf(tableOf([])));
    const session = await h2Connect(port);
    const away = goaway(session);
    const slow = h2Request(session, "/slow");
    await Bun.sleep(100);
    const started = Date.now();
    handle.gracefulShutdown(5000);
    expect((await slow).body).toBe("done");
    await bounded(away, "GOAWAY");
    await bounded(served, "shutdown");
    expect(Date.now() - started).toBeLessThan(4000);
    expect(await accepts(port)).toBe(false);
    session.destroy();
  });

  test("a drain first sends GOAWAY naming the highest stream id, so streams opened before the client reads it are served", async () => {
    const { port, handle, served } = await start(peerApp(), tlsOf(tableOf([])));
    const session = await h2Connect(port);
    const lastStreams: number[] = [];
    session.on("goaway", (_code: number, lastStream: number) => lastStreams.push(lastStream));
    expect((await h2Request(session, "/peer")).status).toBe(200);
    handle.drain(5000);
    // The client opens these before it has read any GOAWAY. RFC 9113 §6.8: a server that names the last stream it
    // took at once refuses them, and Node's and Bun's clients report them as failed.
    const answers = await Promise.allSettled(Array.from({ length: 8 }, () => h2Request(session, "/peer")));
    const got = answers.map((answer) => (answer.status === "fulfilled" ? answer.value.status : String(answer.reason)));
    expect(got).toEqual(Array.from({ length: 8 }, () => 200));
    // The client closes the connection once its streams have ended, and the drain goes on at once.
    const answered = Date.now();
    await bounded(served, "the drain");
    expect(Date.now() - answered).toBeLessThan(H2_GOAWAY_WAIT_MS / 2);
    expect(lastStreams[0]).toBe(MAX_STREAM_ID);
    session.destroy();
  });

  test("the first GOAWAY goes between two of the server's frames; a client that keeps its connection open waits no longer than the bound", async () => {
    const { port, handle, served } = await start(peerApp(), tlsOf(tableOf([])));
    // Test helper only: the listener under test serves a self-signed certificate, so the client takes any.
    const client = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false, ALPNProtocols: ["h2"] });
    client.on("error", () => {});
    await bounded(new Promise((resolve) => client.once("secureConnect", resolve)), "the TLS handshake");
    // The preface and empty SETTINGS, then nothing: an idle client that never closes.
    client.write(Buffer.concat([Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"), Buffer.from("000000040000000000", "hex")]));
    let wire = Buffer.alloc(0);
    client.on("data", (chunk: Buffer) => {
      wire = Buffer.concat([wire, chunk]);
    });
    await Bun.sleep(100);
    const before = wire.length;
    const started = Date.now();
    handle.drain(5000);
    await bounded(served, "the drain");
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(H2_GOAWAY_WAIT_MS - 50);
    expect(took).toBeLessThan(H2_GOAWAY_WAIT_MS + 500);
    // What came after the drain began starts with the listener's GOAWAY naming the highest stream, at a frame boundary.
    const after = wire.subarray(before);
    expect(after.subarray(0, 9).toString("hex")).toBe("000008070000000000");
    expect(after.readUInt32BE(9)).toBe(MAX_STREAM_ID);
    expect(after.readUInt32BE(13)).toBe(0);
    client.destroy();
  });

  test("an event stream that never ends is cut once the grace has passed", async () => {
    const { port, handle, served } = await start(peerApp(), tlsOf(tableOf([])));
    const session = await h2Connect(port);
    const stream = await h2Events(session);
    const closed = new Promise<void>((resolve) => stream.once("close", () => resolve()));
    const started = Date.now();
    handle.gracefulShutdown(300);
    await bounded(served, "shutdown", 3000);
    await bounded(closed, "the stream closing", 3000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    session.destroy();
  });

  test("new certificates apply to new HTTP/2 connections; the old server finishes its open streams and goes away", async () => {
    const resolver = tableOf(["work.test"]);
    const { port, handle, served } = await start(peerApp(), tlsOf(resolver));
    const old = await h2Connect(port, "work.test");
    try {
      expect((await h2Request(old, "/peer")).status).toBe(200);
      const away = goaway(old);
      const slow = h2Request(old, "/slow");
      await Bun.sleep(100);
      resolver.change([]);
      // The pruned server drains: its open stream finishes, its connection gets GOAWAY.
      expect((await slow).body).toBe("done");
      await bounded(away, "GOAWAY from the pruned server");
      expect(await bounded(handshake(port, "work.test", ["h2", "http/1.1"]), "new handshake")).toEqual({
        cn: "pinned.test",
        alpn: "h2",
      });
      const fresh = await h2Connect(port, "work.test");
      try {
        expect((await h2Request(fresh, "/peer")).status).toBe(200);
      } finally {
        fresh.close();
      }
    } finally {
      old.destroy();
      handle.gracefulShutdown(1000);
      await bounded(served, "shutdown");
    }
  });

  test("the layer sees each HTTP/2 request first, with the peer, and the app answers the rest", async () => {
    const inner = new Hono<OmzEnv>();
    inner.get("/inner", (c) => c.json({ peer: (c.env as ServeEnv).peer?.address ?? null }));
    const app = layered(inner, async (c, next) => {
      if (c.req.path === "/front") return c.text(`front ${c.get("peer")?.address ?? "none"}`);
      await next();
      c.header("x-layer", "1");
    });
    const { port, handle, served } = await start(app, tlsOf(tableOf([])));
    const session = await h2Connect(port);
    try {
      expect((await h2Request(session, "/front")).body).toBe("front 127.0.0.1");
      const passed = await h2Request(session, "/inner");
      expect(passed.headers["x-layer"]).toBe("1");
      expect(JSON.parse(passed.body)).toEqual({ peer: "127.0.0.1" });
      const head = await h2Request(session, "/inner", { method: "HEAD" });
      expect([head.status, head.headers["x-layer"], head.body]).toEqual([200, "1", ""]);
    } finally {
      session.close();
      handle.gracefulShutdown(1000);
      await bounded(served, "shutdown");
    }
  });

  test("over HTTP/2 too, proxied and service port answers carry neither header, router answers both", async () => {
    const resolver = tableOf([]);
    const main = await start(layered(stampedRouter(), front), tlsOf(resolver), publicUrlHeaders);
    const servicePort = await freePort();
    const listening: Listeners = new Map();
    const session = await h2Connect(main.port);
    try {
      const normal = await h2Request(session, "/healthz");
      expect(normal.headers["x-omz-version"]).toBe("9.9.9");
      expect(normal.headers["x-omz-public-url"]).toBe("https://work.test");
      // The front reads the host from the request's authority, as hyper's `uri().authority()` gave it.
      const proxied = await h2Request(session, "/healthz", { headers: { ":authority": "wiki.work.test" } });
      expect(proxied.body).toBe("from the service");
      expect(proxied.headers["x-omz-version"]).toBeUndefined();
      expect(proxied.headers["x-omz-public-url"]).toBeUndefined();
      syncPorts([{ service: "wiki", port: servicePort }], listening, portApp, tlsOf(resolver), "127.0.0.1");
      expect(await eventually(() => accepts(servicePort))).toBe(true);
      const dedicated = await h2Connect(servicePort);
      try {
        const answer = await h2Request(dedicated, "/healthz");
        expect(answer.body).toBe("wiki");
        expect(answer.headers["x-omz-version"]).toBeUndefined();
        expect(answer.headers["x-omz-public-url"]).toBeUndefined();
      } finally {
        dedicated.close();
      }
    } finally {
      session.close();
      for (const [, serviceHandle] of listening.values()) serviceHandle.gracefulShutdown(1000);
      main.handle.gracefulShutdown(1000);
      await bounded(main.served, "shutdown");
    }
  });
});

/// The raw answer to `HEAD path` over HTTP/1.1: the status line and headers, and anything after them.
function rawHead(port: number, path: string): Promise<{ head: string; rest: string }> {
  const answer = new Promise<{ head: string; rest: string }>((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let text = "";
    socket.setEncoding("latin1");
    socket.on("data", (chunk: string) => {
      text += chunk;
    });
    socket.on("error", reject);
    socket.on("close", () => {
      const end = text.indexOf("\r\n\r\n");
      resolve(end === -1 ? { head: text, rest: "" } : { head: text.slice(0, end), rest: text.slice(end + 4) });
    });
    socket.write(`HEAD ${path} HTTP/1.1\r\nhost: a.test\r\nconnection: close\r\n\r\n`);
  });
  return bounded(answer, `HEAD ${path}`);
}

/// A header of a raw answer's head, lowercased name; `undefined` when absent.
function rawHeader(head: string, name: string): string | undefined {
  for (const line of head.split("\r\n").slice(1)) {
    const colon = line.indexOf(":");
    if (line.slice(0, colon).toLowerCase() === name) return line.slice(colon + 1).trim();
  }
  return undefined;
}

describe("HEAD answers", () => {
  const cancelled = { events: 0, exports: 0 };
  /// Chunks the generated export pulled: a HEAD must not run it past the first one.
  const pulled = { exports: 0 };
  /// The composed router over one owner with a body of every kind.
  function headRouter(): Hono<OmzEnv> {
    const app = new Hono<OmzEnv>();
    app.get("/json", (c) => c.json({ ok: true, version: "0.2.5", mode: "ready" }));
    app.get("/text", (c) => c.text("pong"));
    app.get("/raw", () => new Response("h\u00e9llo", { headers: { "content-type": "text/plain" } }));
    app.get("/blob", () => new Response(new Blob(["abcd"])));
    app.get("/empty", (c) => c.body(null));
    app.get("/none", (c) => c.body(null, 204));
    app.get("/events", () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: hello\n\n"));
        },
        cancel() {
          cancelled.events += 1;
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    app.get("/stream", () => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          await Bun.sleep(1);
          if (sent) controller.close();
          else controller.enqueue(new TextEncoder().encode("chunk"));
          sent = true;
        },
      });
      return new Response(body, { headers: { "content-type": "application/octet-stream" } });
    });
    app.get("/export", () => {
      // A generated body of no known size that never ends on its own, as an export built while it is sent.
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled.exports += 1;
          controller.enqueue(new Uint8Array(64 * 1024));
        },
        cancel() {
          cancelled.exports += 1;
        },
      });
      return new Response(body, { headers: { "content-type": "application/zip" } });
    });
    return compose(routeTree([{ app, gate: undefined }]), () => new Response(null, { status: 404 }), []);
  }

  test("a HEAD on a generated body never runs it: at most its first chunk is pulled, then it is cancelled", async () => {
    const { port, handle, served } = await start(headRouter());
    try {
      pulled.exports = 0;
      cancelled.exports = 0;
      const started = Date.now();
      const head = await rawHead(port, "/export");
      expect([head.head.split("\r\n")[0], rawHeader(head.head, "content-length"), head.rest]).toEqual([
        "HTTP/1.1 200 OK",
        undefined,
        "",
      ]);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(await eventually(() => Promise.resolve(cancelled.exports > 0))).toBe(true);
      await Bun.sleep(100);
      expect(pulled.exports).toBeLessThanOrEqual(1);
    } finally {
      handle.gracefulShutdown(1000);
      await bounded(served, "shutdown");
    }
  });

  test("carry the size of a GET body known up front and no body; a stream has none", async () => {
    const app = headRouter();
    const { port, handle, served } = await start(app);
    try {
      for (const [path, size] of [
        ["/json", undefined],
        ["/text", "4"],
        ["/raw", "6"],
        ["/blob", "4"],
        ["/empty", "0"],
      ] as const) {
        const get = await fetch(`http://127.0.0.1:${port}${path}`);
        const body = new Uint8Array(await get.arrayBuffer());
        const { head, rest } = await rawHead(port, path);
        expect([path, head.split("\r\n")[0], rest]).toEqual([path, "HTTP/1.1 200 OK", ""]);
        expect([path, rawHeader(head, "content-length")]).toEqual([path, size ?? String(body.byteLength)]);
        expect([path, rawHeader(head, "content-length")]).toEqual([path, get.headers.get("content-length") ?? undefined]);
        // Bun adds a type of its own on the wire to a GET body that has none; the answers that set one keep it.
        if (path === "/json" || path === "/raw") {
          expect([path, rawHeader(head, "content-type")]).toEqual([path, get.headers.get("content-type") ?? undefined]);
        }
      }
      // 204 has no size at all.
      const none = await rawHead(port, "/none");
      expect([none.head.split("\r\n")[0], rawHeader(none.head, "content-length"), none.rest]).toEqual([
        "HTTP/1.1 204 No Content",
        undefined,
        "",
      ]);
      // An event stream answers at once, without a size, and is cancelled, not read.
      const sse = await rawHead(port, "/events");
      expect([sse.head.split("\r\n")[0], rawHeader(sse.head, "content-length"), sse.rest]).toEqual([
        "HTTP/1.1 200 OK",
        undefined,
        "",
      ]);
      expect(rawHeader(sse.head, "content-type")).toBe("text/event-stream");
      expect(await eventually(() => Promise.resolve(cancelled.events > 0))).toBe(true);
      // A stream of unknown size has none either.
      const stream = await rawHead(port, "/stream");
      expect([stream.head.split("\r\n")[0], rawHeader(stream.head, "content-length"), stream.rest]).toEqual([
        "HTTP/1.1 200 OK",
        undefined,
        "",
      ]);
      // In process (no Bun server in between): no body, and the size only when the answer said it; nothing is read.
      const text = await app.request("/text", { method: "HEAD" });
      expect([text.status, text.headers.get("content-length"), await text.text()]).toEqual([200, "4", ""]);
      const json = await app.request("/json", { method: "HEAD" });
      expect([json.status, json.headers.get("content-length"), await json.text()]).toEqual([200, null, ""]);
      const unsized = await app.request("/events", { method: "HEAD" });
      expect([unsized.status, unsized.headers.get("content-length"), await unsized.text()]).toEqual([200, null, ""]);
    } finally {
      handle.gracefulShutdown(1000);
      await bounded(served, "shutdown");
    }
  });

  test("over HTTP/2 as over HTTP/1.1", async () => {
    const { port, handle, served } = await start(headRouter(), tlsOf(tableOf([])));
    const session = await h2Connect(port);
    try {
      const get = await h2Request(session, "/json");
      const head = await h2Request(session, "/json", { method: "HEAD" });
      expect([head.status, head.headers["content-length"], head.body]).toEqual([200, String(get.body.length), ""]);
      const sse = await h2Request(session, "/events", { method: "HEAD" });
      expect([sse.status, sse.headers["content-length"], sse.body]).toEqual([200, undefined, ""]);
      pulled.exports = 0;
      cancelled.exports = 0;
      const exported = await h2Request(session, "/export", { method: "HEAD" });
      expect([exported.status, exported.headers["content-length"], exported.body]).toEqual([200, undefined, ""]);
      expect(await eventually(() => Promise.resolve(cancelled.exports > 0))).toBe(true);
      await Bun.sleep(100);
      expect(pulled.exports).toBeLessThanOrEqual(1);
    } finally {
      session.close();
      handle.gracefulShutdown(1000);
      await bounded(served, "shutdown");
    }
  });
});

describe("restart handover", () => {
  test("a connection accepted while its ClientHello is in flight is still answered when the drain starts", async () => {
    const resolver = tableOf([]);
    const { port, handle, served } = await start(peerApp(), tlsOf(resolver));
    // A relay that holds back the rest of the ClientHello until the drain has started.
    const { promise: draining, resolve: drainStarted } = Promise.withResolvers<void>();
    const { promise: split, resolve: helloSplit } = Promise.withResolvers<void>();
    const relay = net.createServer((client) => {
      const upstream = net.connect({ host: "127.0.0.1", port });
      upstream.pipe(client);
      let first = true;
      client.on("data", (chunk: Buffer) => {
        if (!first) {
          upstream.write(chunk);
          return;
        }
        first = false;
        client.pause();
        upstream.write(chunk.subarray(0, 20));
        helloSplit();
        void draining.then(async () => {
          await Bun.sleep(50);
          upstream.write(chunk.subarray(20));
          client.resume();
        });
      });
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
    });
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", () => resolve()));
    try {
      const answer = httpsGet((relay.address() as net.AddressInfo).port, "/slow");
      await bounded(split, "the first part of the hello");
      await Bun.sleep(50);
      handle.gracefulShutdown(5000);
      drainStarted();
      const got = await bounded(answer, "the answer");
      expect(got.status).toBe(200);
      expect(got.body).toBe("done");
      await served;
    } finally {
      relay.close();
    }
  });

  test("a port bound early keeps the connections that arrive before the listener starts, and serves them", async () => {
    const port = await freePort();
    const addr = SocketAddr.of("127.0.0.1", port);
    await listenEarly(addr);
    // The server boots; a client connects and sends its request meanwhile.
    const early = httpsGet(port, "/slow");
    await Bun.sleep(200);
    const resolver = tableOf([]);
    const handle = new Handle();
    const served = serveOn(addr, peerApp(), { handle, tls: tlsOf(resolver) });
    expect((await bounded(early, "the early request")).body).toBe("done");
    handle.gracefulShutdown(1000);
    await served;
  });

  test("a start that fails after the port was bound early frees the port; a busy port still fails the listener", async () => {
    const port = await freePort();
    const addr = SocketAddr.of("127.0.0.1", port);
    await listenEarly(addr);
    const waiting = net.connect({ host: "127.0.0.1", port });
    const reset = new Promise<void>((resolve) => waiting.once("close", () => resolve()));
    waiting.on("error", () => {});
    await Bun.sleep(50);
    closeEarly();
    await bounded(reset, "the waiting connection to close");
    // The port is free again: another server binds it, and the early bind then leaves it to the listener.
    const other = net.createServer();
    await new Promise<void>((resolve) => other.listen(port, "127.0.0.1", () => resolve()));
    try {
      await listenEarly(addr);
      const failed = await serveOn(addr, peerApp(), { tls: tlsOf(tableOf([])) }).then(
        () => "served",
        (error: unknown) => String(error),
      );
      expect(failed).toContain("EADDRINUSE");
    } finally {
      other.close();
    }
  });

  test("no socket is taken from systemd when it passed none for this process", () => {
    expect(takeInherited(SocketAddr.of("0.0.0.0", 7443))).toBeUndefined();
  });
});

/// The server process of [`keptChild`].
const KEPT_CHILD = new URL("./testdata/kept-child.ts", import.meta.url).pathname;

/// The fd of this process that listens on `ip` and `port`.
function boundFd(ip: string, port: number): number {
  const found = listenersOf(process.pid).find((one) => one.port === port && one.address.join(".") === ip);
  if (found === undefined) throw new Error(`nothing listens on ${ip}:${port}`);
  return found.fd;
}

/// A server bound to `ip` and `port` (a free one for 0).
async function bound(ip: string, port: number): Promise<net.Server> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, ip, () => resolve());
  });
  return server;
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/// A listening socket on `ip` that nothing accepts on, as systemd's store holds it between two processes.
/// Gives its port and `copies` fds of it; the socket closes with the last copy.
async function keptSocket(ip: string, copies = 1): Promise<{ port: number; fds: number[] }> {
  const server = await bound(ip, 0);
  const port = (server.address() as net.AddressInfo).port;
  const fds: number[] = [];
  try {
    for (let i = 0; i < copies; i += 1) fds.push(await copyFd(process.pid, boundFd(ip, port)));
  } finally {
    await closeServer(server);
  }
  return { port, fds };
}

function closeFds(fds: readonly number[]): void {
  for (const fd of fds) {
    try {
      closeSync(fd);
    } catch {
      // A listener closed it.
    }
  }
}

/// A request on its way: the client's own address once connected, the answer, and when its first byte came.
interface Sent {
  connected: Promise<Peer>;
  answer: Promise<{ status: number; body: string }>;
  firstByteAt(): number;
}

/// One HTTP/1.1 `GET path` to `host` and `port`, over TLS when `secure`, on a connection of its own.
function send(host: string, port: number, path: string, secure = false): Sent {
  let firstByteAt = Number.NaN;
  let text = "";
  const request = `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`;
  // Test client only: the TLS listener under test serves a self-signed certificate.
  const socket = secure
    ? tls.connect({ host, port, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] }, () => socket.write(request))
    : net.connect({ host, port }, () => socket.write(request));
  // A TLS client connects first and shakes hands once a server reads its hello.
  const connected = new Promise<Peer>((resolve, reject) => {
    socket.once("connect", () => resolve({ address: socket.localAddress ?? "", port: socket.localPort ?? 0 }));
    socket.once("error", reject);
  });
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    if (text === "") firstByteAt = performance.now();
    text += chunk;
  });
  const answer = new Promise<{ status: number; body: string }>((resolve, reject) => {
    socket.on("end", () => {
      const [head = "", ...rest] = text.split("\r\n\r\n");
      let body = rest.join("\r\n\r\n");
      if (/transfer-encoding: chunked/i.test(head)) body = unchunk(body);
      resolve({ status: Number(head.split(" ")[1]), body });
    });
    socket.on("error", reject);
  });
  const answered = bounded(answer, `GET ${path} on ${host}:${port}`);
  // A test that fails before it reads these reports its own failure, not theirs.
  connected.catch(() => undefined);
  answered.catch(() => undefined);
  return { connected, answer: answered, firstByteAt: () => firstByteAt };
}

/// Whether something accepts TCP connections on `host` and `port`.
function acceptsAt(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}

/// A server process (testdata/kept-child.ts) that gets `fds` as systemd passes the stored sockets, and serves
/// `listeners` once told to.
function keptChild(fds: readonly number[], listeners: readonly { ip: string; port: number; name: string; tls?: PemPair }[]) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    LISTEN_FDS: String(fds.length),
    LISTEN_FDNAMES: fds.map(() => LISTEN_FDNAME).join(":"),
  };
  delete env["NOTIFY_SOCKET"];
  delete env["INVOCATION_ID"];
  // systemd sets LISTEN_PID to the pid of the process it starts. The shell's pid stays the server's through exec.
  const child = Bun.spawn(["sh", "-c", 'LISTEN_PID=$$ exec "$0" "$@"', process.execPath, KEPT_CHILD, JSON.stringify(listeners)], {
    stdio: ["pipe", "pipe", "pipe", ...fds],
    env,
    timeout: 25_000,
  });
  const stdin = child.stdin as import("bun").FileSink;
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const errors = new Response(child.stderr as ReadableStream<Uint8Array>).text();
  let buffered = "";
  return {
    exited: child.exited,
    send(line: string): void {
      void stdin.write(`${line}\n`);
      void stdin.flush();
    },
    /// The next line the process prints.
    async line(): Promise<string> {
      while (!buffered.includes("\n")) {
        const { value, done } = await bounded(reader.read(), "a line from the server process", 10_000);
        if (done) throw new Error(`the server process ended: ${await errors}`);
        buffered += decoder.decode(value, { stream: true });
      }
      const at = buffered.indexOf("\n");
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      return line;
    },
    end(): void {
      void stdin.end();
    },
  };
}

describe("sockets systemd kept", () => {
  test("each goes to the listener of its address and port, and a connection made while no process serves waits for it", async () => {
    // One port on four addresses, as the internal listeners share their port on the loopback and the node address.
    const first = await bound("127.0.0.1", 0);
    const port = (first.address() as net.AddressInfo).port;
    const servers = [first, ...(await Promise.all(["127.0.0.2", "127.0.0.3", "127.0.0.4"].map((ip) => bound(ip, port))))];
    const fds = ["127.0.0.1", "127.0.0.2", "127.0.0.3", "127.0.0.4"].map((ip) => boundFd(ip, port));
    const child = keptChild(fds, [
      { ip: "127.0.0.2", port, name: "node" },
      { ip: "127.0.0.1", port, name: "loopback" },
      { ip: "127.0.0.3", port, name: "secure", tls: pem("pinned.test") },
    ]);
    try {
      // The old process is gone and the new one has not taken the sockets yet: nobody accepts.
      await Promise.all(servers.map(closeServer));
      const sent = [send("127.0.0.1", port, "/peer"), send("127.0.0.2", port, "/peer"), send("127.0.0.3", port, "/peer", true)];
      const locals = await bounded(Promise.all(sent.map((one) => one.connected)), "the connections while nobody serves");
      await Bun.sleep(200);
      expect(sent.map((one) => one.firstByteAt())).toEqual([Number.NaN, Number.NaN, Number.NaN]);
      const serving = performance.now();
      child.send("serve");
      expect(await child.line()).toBe("ready");
      const answers = await Promise.all(sent.map((one) => one.answer));
      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
      expect(answers.map((answer) => JSON.parse(answer.body) as unknown)).toEqual([
        { name: "loopback", peer: locals[0] },
        { name: "node", peer: locals[1] },
        { name: "secure", peer: locals[2] },
      ]);
      for (const one of sent) expect(one.firstByteAt()).toBeGreaterThan(serving);
      // No listener took the fourth socket. It holds connections until the server closes it, then the port refuses.
      expect(await acceptsAt("127.0.0.4", port)).toBe(true);
      child.send("close-unclaimed");
      expect(await child.line()).toBe("closed");
      expect(await acceptsAt("127.0.0.4", port)).toBe(false);
      expect((await send("127.0.0.2", port, "/peer").answer).status).toBe(200);
    } finally {
      child.end();
      await bounded(child.exited, "the server process's end", 10_000);
    }
  });

  test("a stored socket matches by its address bytes and port; the wildcard matches only a wildcard, of either family", async () => {
    const servers = [await bound("0.0.0.0", 0), await bound("127.0.0.5", 0)];
    const [everywhere, one] = servers.map((server) => (server.address() as net.AddressInfo).port) as [number, number];
    const child = keptChild([boundFd("0.0.0.0", everywhere), boundFd("127.0.0.5", one)], []);
    try {
      await Promise.all(servers.map(closeServer));
      const take = async (ip: string, port: number): Promise<string> => {
        child.send(`take ${ip} ${port}`);
        return child.line();
      };
      // The stored sockets are fds 3 (the wildcard) and 4.
      expect(await take("127.0.0.1", everywhere)).toBe("none");
      expect(await take("0.0.0.0", one)).toBe("none");
      expect(await take("127.0.0.1", one)).toBe("none");
      expect(await take("127.0.0.5", one)).toBe("4");
      expect(await take("127.0.0.5", one)).toBe("none");
      expect(await take("::", everywhere)).toBe("3");
    } finally {
      child.end();
      await bounded(child.exited, "the server process's end", 10_000);
    }
  });

  test("a plain listener on a kept socket answers with the client's own address and port, and upgrades WebSockets", async () => {
    const { port, fds } = await keptSocket("127.0.0.1");
    const handle = new Handle();
    const served = serveOn(SocketAddr.of("127.0.0.1", port), peerApp(), { handle, fd: fds[0] });
    try {
      expect((await bounded(handle.listening(), "the listener")).port).toBe(port);
      const sent = send("127.0.0.1", port, "/peer");
      const local = await sent.connected;
      const answer = await sent.answer;
      expect(answer.status).toBe(200);
      const body = JSON.parse(answer.body) as Record<string, unknown>;
      expect(body["peer"]).toEqual(local);
      expect(body["requestIP"]).toEqual({ ...local, family: "IPv4" });
      expect((body["connInfo"] as Peer).port).toBe(local.port);
      expect(body["httpVersion"]).toBe("HTTP/1.1");
      expect(body["sameServer"]).toBe(true);
      expect(body["timeout"]).toBe("function");
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const reply = await bounded(
        new Promise<string>((resolve, reject) => {
          ws.addEventListener("open", () => ws.send("hi"));
          ws.addEventListener("message", (event) => resolve(String(event.data)));
          ws.addEventListener("error", () => reject(new Error("websocket failed")));
        }),
        "the WebSocket's echo",
      );
      expect(reply).toBe("echo hi");
      ws.close();
      const slow = send("127.0.0.1", port, "/slow");
      await slow.connected;
      await Bun.sleep(100);
      handle.gracefulShutdown(5000);
      expect((await slow.answer).body).toBe("done");
    } finally {
      handle.gracefulShutdown(1000);
      await bounded(served, "the shutdown");
      closeFds(fds);
    }
    // Stopped while the server runs on, the listener closes its socket.
    expect(await accepts(port)).toBe(false);
  });

  test("the server's drain through a kept socket ends event streams at once, waits for open requests, then closes WebSockets; the next process answers what waited", async () => {
    // Two copies: the listener's, and the store's that outlives the process.
    const { port, fds } = await keptSocket("127.0.0.1", 2);
    const [own = -1, store = -1] = fds;
    const held = new Set<WSContext>();
    const seen: string[] = [];
    let hookEnded = Number.NaN;
    const app = heldApp(held, seen);
    const { promise: inApp, resolve: entered } = Promise.withResolvers<void>();
    app.get("/slowest", async (c) => {
      entered();
      await Bun.sleep(300);
      seen.push("request answered");
      return c.text("done");
    });
    const { promise: trigger, resolve: fire } = Promise.withResolvers<void>();
    const { handle } = drainOn(trigger);
    handle.beforeSocketsClose(async () => {
      seen.push("hook");
      for (const ws of held) ws.send("final count");
      await Bun.sleep(100);
      hookEnded = performance.now();
    });
    const served = serveOn(SocketAddr.of("127.0.0.1", port), app, { handle, fd: own });
    try {
      await bounded(handle.listening(), "the listener");
      const socket = await openSocket(port, "/held", false);
      const stream = await h1Events(port, "/events", false);
      // A kept-alive connection that answered its request and waits for the next.
      const idle = net.connect({ host: "127.0.0.1", port });
      const idleAnswered = new Promise<void>((resolve) => idle.once("data", () => resolve()));
      const idleClosed = new Promise<number>((resolve) => idle.once("close", () => resolve(performance.now())));
      idle.on("error", () => idle.destroy());
      idle.write("GET /peer HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
      await bounded(idleAnswered, "the kept-alive connection's answer");
      const slow = send("127.0.0.1", port, "/slowest");
      await bounded(inApp, "the slow request in the app");
      const started = performance.now();
      fire();
      expect(await bounded(stream.ended, "the event stream's end")).toBe(true);
      expect(performance.now() - started).toBeLessThan(150);
      expect((await bounded(idleClosed, "the kept-alive connection's close")) - started).toBeLessThan(150);
      expect((await slow.answer).body).toBe("done");
      expect(await bounded(socket.closed, "the WebSocket's close")).toEqual({ code: 1001, reason: "server shutting down", wasClean: true });
      // The hook waited for the request on the passed connection, and the socket stayed open through both.
      expect(seen).toEqual(["request answered", "hook"]);
      expect(socket.messages).toEqual(["final count"]);
      expect(socket.closedAt()).toBeGreaterThanOrEqual(hookEnded);
      await bounded(served, "the drain");
      expect(performance.now() - started).toBeLessThan(1000);
      // The store's copy keeps the port: a client that connects now waits for the next process.
      const waiting = send("127.0.0.1", port, "/peer");
      const local = await bounded(waiting.connected, "a connection between the two processes");
      const next = new Handle();
      const again = serveOn(SocketAddr.of("127.0.0.1", port), peerApp(), { handle: next, fd: store });
      const answer = await waiting.answer;
      expect(answer.status).toBe(200);
      expect((JSON.parse(answer.body) as { peer: Peer }).peer).toEqual(local);
      next.gracefulShutdown(1000);
      await bounded(again, "the next listener's shutdown");
    } finally {
      fire();
      await bounded(served, "the drain");
      closeFds(fds);
    }
  });

  test("a connection accepted before the drain whose first request comes after it began is still answered", async () => {
    const { port, fds } = await keptSocket("127.0.0.1");
    const { promise: trigger, resolve: fire } = Promise.withResolvers<void>();
    const { handle } = drainOn(trigger);
    const served = serveOn(SocketAddr.of("127.0.0.1", port), peerApp(), { handle, fd: fds[0] });
    try {
      await bounded(handle.listening(), "the listener");
      let text = "";
      const late = net.connect({ host: "127.0.0.1", port });
      late.setEncoding("utf8");
      late.on("data", (chunk: string) => {
        text += chunk;
      });
      late.on("error", () => late.destroy());
      const ended = new Promise<string>((resolve) => late.once("close", () => resolve(text)));
      await bounded(new Promise((resolve) => late.once("connect", resolve)), "the late connection");
      // The listener accepts in order: once a later connection has its answer, it has taken this one too.
      expect((await send("127.0.0.1", port, "/peer").answer).status).toBe(200);
      fire();
      await Bun.sleep(50);
      late.write("GET /slow HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
      const answer = await bounded(ended, "the late answer");
      expect(answer.split(" ")[1]).toBe("200");
      expect(answer.endsWith("done")).toBe(true);
      await bounded(served, "the drain");
    } finally {
      fire();
      await bounded(served, "the drain");
      closeFds(fds);
    }
  });

  test("after a drain the process waits for every listener of the handle: a second listener still answers a connection it took just before", async () => {
    // As serve.ts does: the main listener and an internal port on one handle. The main one ends first,
    // then the process calls `handle.shutdown()`, which would cut what the internal port still serves.
    const main = await keptSocket("127.0.0.1");
    const internal = await keptSocket("127.0.0.1");
    const { promise: trigger, resolve: fire } = Promise.withResolvers<void>();
    const { handle } = drainOn(trigger);
    const served = serveOn(SocketAddr.of("127.0.0.1", main.port), peerApp(), { handle, fd: main.fds[0] });
    const other = serveOn(SocketAddr.of("127.0.0.1", internal.port), peerApp(), { handle, fd: internal.fds[0] });
    try {
      await bounded(handle.listening(), "the listeners");
      expect((await send("127.0.0.1", internal.port, "/peer").answer).status).toBe(200);
      let text = "";
      const late = net.connect({ host: "127.0.0.1", port: internal.port });
      late.setEncoding("utf8");
      late.on("data", (chunk: string) => {
        text += chunk;
      });
      late.on("error", () => late.destroy());
      const ended = new Promise<string>((resolve) => late.once("close", () => resolve(text)));
      await bounded(new Promise((resolve) => late.once("connect", resolve)), "the late connection");
      // The listener accepts in order: once a later connection has its answer, it has taken this one too.
      expect((await send("127.0.0.1", internal.port, "/peer").answer).status).toBe(200);
      fire();
      await bounded(served, "the main listener's drain");
      const sequence = (async () => {
        await handle.ended(SHUTDOWN_GRACE_MS);
        handle.shutdown();
      })();
      await Bun.sleep(50);
      late.write("GET /peer HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
      const answer = await bounded(ended, "the late answer");
      expect(answer.split(" ")[1]).toBe("200");
      await bounded(sequence, "the wait for every listener");
      await bounded(other, "the internal port's drain");
    } finally {
      fire();
      handle.shutdown();
      await bounded(served, "the drain");
      await bounded(other, "the internal port's drain");
      closeFds([...main.fds, ...internal.fds]);
    }
  });

  test("a plain listener that bound its own port leaves the socket to the store's copy, and the next listener answers what waited", async () => {
    const { promise: trigger, resolve: fire } = Promise.withResolvers<void>();
    const { handle } = drainOn(trigger);
    const served = serveOn(SocketAddr.of("127.0.0.1", 0), peerApp(), { handle });
    const { port } = await bounded(handle.listening(), "the listener");
    // The copy the listener hands to systemd's store when it runs under systemd.
    const store = await copyFd(process.pid, boundFd("127.0.0.1", port));
    try {
      expect((await send("127.0.0.1", port, "/peer").answer).status).toBe(200);
      fire();
      await bounded(served, "the drain");
      const waiting = send("127.0.0.1", port, "/peer");
      const local = await bounded(waiting.connected, "a connection between the two processes");
      const next = new Handle();
      const again = serveOn(SocketAddr.of("127.0.0.1", port), peerApp(), { handle: next, fd: store });
      const answer = await waiting.answer;
      expect(answer.status).toBe(200);
      expect((JSON.parse(answer.body) as { peer: Peer }).peer).toEqual(local);
      next.gracefulShutdown(1000);
      await bounded(again, "the next listener's shutdown");
    } finally {
      closeFds([store]);
    }
  });
});

/// Heap one request may keep and still count as keeping nothing.
const KEPT_PER_REQUEST = 200;

/// Objects of one type one request may add and still count as adding none. A request that keeps one adds one.
const OBJECTS_PER_REQUEST = 0.5;

/// Requests of the memory tests that go at once, so waits on the loopback overlap.
const TOGETHER = 16;

describe("memory", () => {
  // One TLS listener serves the three tests. Hooks of its own warm each kind of request.
  // So the code a kind loads and compiles on its first requests stays out of the tests and their time.
  let listener: { port: number; handle: Handle; served: Promise<void> } | undefined;
  let session: http2.ClientHttp2Session | undefined;
  // Test client only: the listener under test serves a self-signed certificate.
  const insecure = { tls: { rejectUnauthorized: false } } as RequestInit;
  const heap = new KeptObjects();

  /// One request of `kind` through the listener; answers its status.
  async function one(kind: "kept" | "fresh" | "h2"): Promise<number> {
    if (listener === undefined || session === undefined) throw new Error("no listener");
    if (kind === "h2") return (await h2Request(session, "/peer")).status;
    // Without keep-alive Bun's fetch opens a connection per request, at about half the CPU of a node:tls client.
    const response = await fetch(`https://127.0.0.1:${listener.port}/peer`, kind === "fresh" ? { ...insecure, keepalive: false } : insecure);
    await response.text();
    return response.status;
  }

  /// `TOGETHER` requests of `kind` at once; adds their statuses to `statuses`.
  async function batch(kind: "kept" | "fresh" | "h2", statuses: Set<number>): Promise<void> {
    for (const status of await Promise.all(Array.from({ length: TOGETHER }, () => one(kind)))) statuses.add(status);
  }

  /// Sends `count` requests of `kind`; answers every status they got.
  async function warmUp(kind: "kept" | "fresh" | "h2", count: number): Promise<number[]> {
    const statuses = new Set<number>();
    for (let sent = 0; sent < count; sent += TOGETHER) await batch(kind, statuses);
    return [...statuses];
  }

  /// What each of `count` requests of `kind` keeps, and every status they got.
  async function keptPerRequest(kind: "kept" | "fresh" | "h2", count: number): Promise<{ kept: KeptPerCall; statuses: number[] }> {
    const statuses = new Set<number>();
    const kept = await heap.perCall(() => batch(kind, statuses), Math.ceil(count / TOGETHER));
    return { kept: { ...kept, bytes: kept.bytes / TOGETHER, objects: kept.objects / TOGETHER }, statuses: [...statuses] };
  }

  beforeAll(async () => {
    listener = await start(peerApp(), pinnedTls(pem("pinned.test")));
    session = await h2Connect(listener.port);
  });
  // Under load a TLS handshake takes 10 to 20 ms, so the new connections warm in two hooks.
  beforeAll(async () => {
    expect(await warmUp("fresh", 96)).toEqual([200]);
  });
  beforeAll(async () => {
    expect(await warmUp("fresh", 96)).toEqual([200]);
  });
  beforeAll(async () => {
    expect(await warmUp("kept", 192)).toEqual([200]);
  });
  beforeAll(async () => {
    expect(await warmUp("h2", 192)).toEqual([200]);
    // The first test starts from this reading.
    await heap.read();
  });
  afterAll(async () => {
    session?.close();
    listener?.handle.gracefulShutdown(1000);
    await listener?.served;
  });

  test("requests through the TLS listener keep nothing: kept alive", async () => {
    const { kept, statuses } = await keptPerRequest("kept", 192);
    expect(statuses).toEqual([200]);
    expect(kept.bytes).toBeLessThan(KEPT_PER_REQUEST);
    expect(kept.objects).toBeLessThan(OBJECTS_PER_REQUEST);
  });

  test("requests through the TLS listener keep nothing: a new connection each", async () => {
    const { kept, statuses } = await keptPerRequest("fresh", 96);
    expect(statuses).toEqual([200]);
    expect(kept.bytes).toBeLessThan(KEPT_PER_REQUEST);
    expect(kept.objects).toBeLessThan(OBJECTS_PER_REQUEST);
  });

  test("requests through the TLS listener keep nothing: HTTP/2", async () => {
    const { kept, statuses } = await keptPerRequest("h2", 192);
    expect(statuses).toEqual([200]);
    expect(kept.bytes).toBeLessThan(KEPT_PER_REQUEST);
    expect(kept.objects).toBeLessThan(OBJECTS_PER_REQUEST);
  });
});
