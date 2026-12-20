import { describe, expect, spyOn, test } from "bun:test";
import { createServer, type AddressInfo } from "node:net";

import { Hono } from "hono";

import {
  f64,
  fromValue,
  OmzError,
  websocket,
  WebSocket as WsClient,
} from "../../core/index.ts";
import type { OmzEnv } from "../../core/index.ts";
import { SetupError } from "./error.ts";
import {
  del,
  EntriesSchema,
  type Entry,
  front,
  type HostCert,
  type Hostname,
  isLabel,
  limits,
  list,
  matching,
  place,
  portApp,
  PUBLIC_URL_HEADER,
  put,
  Registry,
  register,
  SETTING,
  unregister,
  upstreamHeaders,
  validUpstream,
  view,
} from "./hostnames.ts";
import { loadHostnames } from "./index.ts";
import { fixture, fixtureWithDb } from "./testing.ts";

function entry(service: string, prefix: string, port: number): Entry {
  return { service, prefix, upstream: "10.0.0.5:8080", port };
}

function hostname(service: string, prefix: string, port: number | undefined): Hostname {
  return { service, prefix, upstream: "10.0.0.5:8080", port };
}

/// What a failing call threw.
function thrown(run: () => unknown): SetupError {
  try {
    run();
  } catch (error) {
    if (error instanceof SetupError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

async function rejected(run: () => Promise<unknown>): Promise<SetupError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof SetupError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

/// The error code a `SetupError` answers with; only the codes `place` can give are expected.
function code(error: SetupError): string {
  const core = error.toOmzError();
  if (core.kind === "domain" || core.kind === "conflict" || core.kind === "bad_request" || core.kind === "invalid") {
    return core.body().error.code;
  }
  throw new Error(`unexpected ${core.kind}: ${core.message}`);
}

/// The code and the field names of a refused field.
function refused(error: SetupError): [string, string[]] {
  const detail = error.toOmzError().body().error;
  return [detail.code, Object.keys(detail.fields ?? {})];
}

function onField(field: string): [string, string[]] {
  return ["invalid_hostname", [field]];
}

/// Whether `settings::get::<Vec<Entry>>` (`serde_json::from_value`) reads `value`.
function accepted(value: unknown): boolean {
  try {
    fromValue(EntriesSchema, value);
  } catch {
    return false;
  }
  return true;
}

function cert(name: string): HostCert {
  return { status: "issuing", not_after: name };
}

function one(headers: Map<string, string[]>, name: string): string | undefined {
  return headers.get(name)?.[0];
}

/// An upstream that answers with the request's method, path and headers.
function echo(): { address: string; stop: () => void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const headers: Record<string, string> = {};
      request.headers.forEach((value, name) => {
        headers[name] = value;
      });
      return Response.json({ method: request.method, path: `${url.pathname}${url.search}`, headers });
    },
  });
  return { address: `127.0.0.1:${server.port}`, stop: () => void server.stop(true) };
}

async function body(response: Response): Promise<Record<string, unknown>> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/// An upstream websocket that answers `ping` with `pong`. Bun's server only takes websocket upgrades, so
/// the Rust test's raw `Upgrade: echo` protocol becomes a websocket here.
function switching(): { address: string; stop: () => void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      return srv.upgrade(request, { data: undefined }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      message(ws, message) {
        if (message === "ping") ws.send("pong");
      },
    },
  });
  return { address: `127.0.0.1:${server.port}`, stop: () => void server.stop(true) };
}

/// `app` behind a server the way the daemon serves a dedicated port, websocket routes included.
function serving(app: Hono<OmzEnv>): { port: number; stop: () => void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, srv) => app.fetch(request, srv),
    websocket,
  });
  return { port: server.port ?? 0, stop: () => void server.stop(true) };
}

async function until(check: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) return false;
    await Bun.sleep(10);
  }
  return true;
}

describe("hostnames", () => {
  test("labels are lowercase dns labels", () => {
    for (const good of ["a", "erp", "my-app2", "x".repeat(63)]) {
      expect(isLabel(good)).toBe(true);
    }
    for (const bad of ["", "-a", "a-", "A", "a.b", "a_b", "x".repeat(64)]) {
      expect(isLabel(bad)).toBe(false);
    }
  });

  test("upstreams are host and port only", () => {
    expect(validUpstream("10.0.0.5:8080")).toBe("10.0.0.5:8080");
    expect(validUpstream("erp.apps.svc.cluster.local:80")).toBe("erp.apps.svc.cluster.local:80");
    expect(validUpstream("[fd00::5]:8080")).toBe("[fd00::5]:8080");
    expect(validUpstream("Erp:81")).toBe("erp:81");
    expect(validUpstream("erp:80")).toBe("erp:80");
    for (const bad of ["erp", "erp:", "erp:80/x", "u@erp:80", "erp:80?a", "erp:99999", ":80", "", "erp:+80"]) {
      expect(() => validUpstream(bad)).toThrow(SetupError);
    }
  });

  test("placing checks the service and prefix and normalizes", () => {
    const placed = place(hostname("erp", " ERP ", undefined), undefined, [], [7443, 7480]);
    expect(placed).toEqual(entry("erp", "erp", 7446));
    expect(refused(thrown(() => place(hostname("Erp", "erp", undefined), undefined, [], [7443, 7480])))).toEqual(
      onField("service"),
    );
    for (const prefix of ["www", "api", "a.b", ""]) {
      const error = thrown(() => place(hostname("erp", prefix, undefined), undefined, [], [7443, 7480]));
      expect(refused(error)).toEqual(onField("prefix"));
    }
    const bad = hostname("erp", "erp", undefined);
    bad.upstream = "nope";
    expect(refused(thrown(() => place(bad, undefined, [], [7443, 7480])))).toEqual(onField("upstream"));
    expect(refused(thrown(() => place(hostname("erp", "erp", 80), undefined, [], [7443, 7480])))).toEqual(
      onField("port"),
    );
  });

  test("ports are given kept or the lowest free one", () => {
    const others = [entry("crm", "crm", 7446), entry("wiki", "wiki", 7448)];
    const auto = place(hostname("erp", "erp", undefined), undefined, others, [7447, 7480]);
    expect(auto.port).toBe(7449);
    const old = entry("erp", "erp", 7460);
    const kept = place(hostname("erp", "books", undefined), old, others, [7443, 7480]);
    expect([kept.port, kept.prefix]).toEqual([7460, "books"]);
    const given = place(hostname("erp", "erp", 9000), old, others, [7443, 7480]);
    expect(given.port).toBe(9000);
    for (const [port, wanted] of [
      [80, "invalid_hostname"],
      [7446, "hostname_taken"],
      [7443, "hostname_taken"],
      [7444, "hostname_taken"],
      [7445, "hostname_taken"],
      [7480, "hostname_taken"],
      [8443, "hostname_taken"],
    ] as const) {
      const error = thrown(() => place(hostname("erp", "erp", port), undefined, others, [8443, 7480]));
      expect(code(error)).toBe(wanted);
    }
    const taken = thrown(() => place(hostname("erp", "crm", undefined), undefined, others, [7443, 7480]));
    expect(code(taken)).toBe("hostname_taken");
    const internal = thrown(() => place(hostname("erp", "erp", 7490), undefined, [], [7443, 7490]));
    expect(code(internal)).toBe("hostname_taken");
    const full: Entry[] = [];
    for (let port = 7446; port <= 7499; port += 1) full.push(entry(`s${port}`, `p${port}`, port));
    const error = thrown(() => place(hostname("erp", "erp", undefined), undefined, full, [7443, 7480]));
    expect(code(error)).toBe("hostname_taken");
  });

  test("hosts match by prefix under the domain only", () => {
    const entries = [entry("erp", "erp", 7446)];
    const found = (host: string): number | undefined => matching(host, "work.example.com", entries)?.port;
    expect(found("erp.work.example.com")).toBe(7446);
    expect(found("ERP.work.example.com:443")).toBe(7446);
    expect(found("erp.work.example.com.")).toBe(7446);
    expect(found("x.erp.work.example.com")).toBeUndefined();
    expect(found("work.example.com")).toBeUndefined();
    expect(found("erpwork.example.com")).toBeUndefined();
    expect(found("crm.work.example.com")).toBeUndefined();
    expect(found("erp.other.example.com")).toBeUndefined();
  });

  test("views use the domain or the dedicated port", () => {
    const address = "203.0.113.7";
    const withDomain = view(entry("erp", "erp", 7446), "work.example.com", address, cert);
    expect(withDomain.host).toBe("erp.work.example.com");
    expect(withDomain.url).toBe("https://erp.work.example.com");
    expect(withDomain.certificate?.not_after).toBe("erp.work.example.com");
    const without = view(entry("erp", "erp", 7446), undefined, address, cert);
    expect(without.host).toBeNull();
    expect(without.url).toBe("https://203.0.113.7:7446");
    expect(without.certificate).toBeNull();
    const v6 = view(entry("erp", "erp", 7446), undefined, "2001:db8::1", cert);
    expect(v6.url).toBe("https://[2001:db8::1]:7446");
  });

  test("upstreams get the original host and forwarding headers", () => {
    const incoming = new Headers();
    incoming.set("host", "evil");
    incoming.set("authorization", "Bearer x");
    incoming.set("cookie", "s=1");
    incoming.set("keep-alive", "5");
    incoming.set("x-forwarded-for", "1.2.3.4");
    incoming.set("upgrade", "websocket");
    const plain = upstreamHeaders(incoming, "erp.work.example.com", "198.51.100.9");
    expect(one(plain, "host")).toBe("erp.work.example.com");
    expect(one(plain, "x-forwarded-host")).toBe("erp.work.example.com");
    expect(one(plain, "x-forwarded-proto")).toBe("https");
    expect(one(plain, "x-forwarded-for")).toBe("198.51.100.9");
    expect(one(plain, "authorization")).toBe("Bearer x");
    expect(one(plain, "cookie")).toBe("s=1");
    expect(plain.get("keep-alive")).toBeUndefined();
    expect(plain.get("upgrade")).toBeUndefined();
    expect(plain.get("connection")).toBeUndefined();
    incoming.set("connection", "keep-alive, Upgrade");
    const socket = upstreamHeaders(incoming, "erp.work.example.com", undefined);
    expect(one(socket, "upgrade")).toBe("websocket");
    expect(one(socket, "connection")).toBe("upgrade");
    expect(socket.get("x-forwarded-for")).toBeUndefined();
    expect(() => upstreamHeaders(incoming, "bad\nhost", undefined)).toThrow();
  });

  test("the registry tells subscribers about changes only", () => {
    const registry = Registry.default();
    let changed = false;
    registry.subscribe(() => {
      changed = true;
    });
    registry.replace([]);
    expect(changed).toBe(false);
    registry.replace([entry("erp", "erp", 7446)]);
    expect(changed).toBe(true);
    expect(registry.entries()).toEqual([entry("erp", "erp", 7446)]);
  });

  test("service hosts are proxied and other hosts pass through", async () => {
    const fx = fixture([]);
    const upstream = echo();
    const erp = entry("erp", "erp", 7446);
    erp.upstream = upstream.address;
    fx.setup.setHostnames([erp]);
    fx.setup.announceDomain("work.example.com");
    const app = new Hono<OmzEnv>();
    // The TCP peer, as the server's connection info sets it.
    app.use(async (c, next) => {
      const peer = (c.env as { peer?: { address: string; port: number } } | undefined)?.peer;
      if (peer !== undefined) c.set("peer", peer);
      await next();
    });
    app.use(front(fx.setup));
    app.get("/", (c) => c.text("daemon"));
    const proxied = await body(
      await app.request(
        "/x?y=1",
        { method: "POST", headers: { host: "erp.work.example.com" } },
        { peer: { address: "198.51.100.9", port: 5000 } },
      ),
    );
    expect(proxied["method"]).toBe("POST");
    expect(proxied["path"]).toBe("/x?y=1");
    const headers = proxied["headers"] as Record<string, string>;
    expect(headers["host"]).toBe("erp.work.example.com");
    expect(headers["x-forwarded-for"]).toBe("198.51.100.9");
    const response = await app.request("/", { headers: { host: "work.example.com" } });
    expect(response.status).toBe(200);
    // The domain's certificate is not active yet: clients keep the address.
    expect(response.headers.get(PUBLIC_URL_HEADER)).toBeNull();
    fx.setup.setHostnames([entry("erp", "erp", 7446)]);
    const dead = fx.setup.hostnames().entries();
    const first = dead[0];
    if (first === undefined) throw new Error("no entry");
    first.upstream = "127.0.0.1:1";
    fx.setup.setHostnames(dead);
    const failed = await app.request("/", { headers: { host: "erp.work.example.com" } });
    expect(failed.status).toBe(502);
    expect(((await body(failed))["error"] as Record<string, unknown>)["code"]).toBe("service_unreachable");
    upstream.stop();
  });

  test("upgrades are bridged to the service", async () => {
    const fx = fixture([]);
    const upstream = switching();
    const chat = entry("chat", "chat", 7446);
    chat.upstream = upstream.address;
    fx.setup.setHostnames([chat]);
    const app = portApp(fx.setup, "chat");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, srv) => app.fetch(request, srv),
      websocket,
    });
    const client = new WebSocket(`ws://127.0.0.1:${server.port}/socket`);
    const pong = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("no pong within 5 s"));
      }, 5000);
      client.addEventListener("open", () => {
        client.send("ping");
      });
      client.addEventListener("message", (event) => {
        clearTimeout(timer);
        resolve(String(event.data));
      });
      client.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("the websocket failed"));
      });
    });
    expect(pong).toBe("pong");
    client.close();
    void server.stop(true);
    upstream.stop();
  });

  test("bytes after a sized answer are dropped and the answer is kept", async () => {
    const fx = fixture([]);
    // A service that sends more than its Content-Length, then closes; hyper read the 2 bytes and dropped the rest.
    const service = createServer((socket) => {
      socket.once("data", () => {
        socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nokEXTRA");
      });
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const erp = entry("erp", "erp", 7446);
    erp.upstream = `127.0.0.1:${(service.address() as AddressInfo).port}`;
    fx.setup.setHostnames([erp]);
    fx.setup.announceDomain("work.example.com");
    const app = new Hono<OmzEnv>();
    app.use(front(fx.setup));
    const response = await app.request("/", { headers: { host: "erp.work.example.com" } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    service.close();
  });

  test("a refused upgrade comes back as the service's answer", async () => {
    const fx = fixture([]);
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("denied", { status: 401, headers: { "x-why": "token" } }),
    });
    const chat = entry("chat", "chat", 7446);
    chat.upstream = `127.0.0.1:${upstream.port}`;
    fx.setup.setHostnames([chat]);
    const proxy = serving(portApp(fx.setup, "chat"));
    const client = new WsClient(`ws://127.0.0.1:${proxy.port}/socket`);
    client.on("error", () => undefined);
    const answer = await new Promise<[number, unknown, string]>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("no answer within 5 s"));
      }, 5000);
      client.on("open", () => {
        clearTimeout(timer);
        reject(new Error("the upgrade went through"));
      });
      client.on("unexpected-response", (_request, response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          text += chunk;
        });
        response.on("end", () => {
          clearTimeout(timer);
          resolve([response.statusCode ?? 0, response.headers["x-why"], text]);
        });
      });
    });
    expect(answer).toEqual([401, "token", "denied"]);
    client.terminate();
    proxy.stop();
    void upstream.stop(true);
  });

  test("pings and pongs cross the bridge both ways", async () => {
    const fx = fixture([]);
    const service = { pings: [] as string[], pongs: [] as string[] };
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, srv) {
        return srv.upgrade(request, { data: undefined }) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.ping("s-ping");
        },
        message() {
          // Control frames only.
        },
        ping(_ws, data) {
          service.pings.push(data.toString());
        },
        pong(_ws, data) {
          service.pongs.push(data.toString());
        },
      },
    });
    const chat = entry("chat", "chat", 7446);
    chat.upstream = `127.0.0.1:${upstream.port}`;
    fx.setup.setHostnames([chat]);
    const proxy = serving(portApp(fx.setup, "chat"));
    const client = new WsClient(`ws://127.0.0.1:${proxy.port}/socket`, { autoPong: false });
    const seen = { pings: [] as string[], pongs: [] as string[] };
    client.on("ping", (data) => {
      seen.pings.push(data.toString());
      client.pong("c-pong");
    });
    client.on("pong", (data) => {
      seen.pongs.push(data.toString());
    });
    client.on("error", () => undefined);
    // The service's ping reaches the client, and the client's pong reaches the service.
    expect(await until(() => service.pongs.length > 0)).toBe(true);
    expect(seen.pings).toEqual(["s-ping"]);
    expect(service.pongs).toEqual(["c-pong"]);
    // The client's ping reaches the service, and the service's pong reaches the client.
    // Bun answers client pings itself as well and has no switch to stop it, so a second pong arrives.
    client.ping("c-ping");
    expect(await until(() => seen.pongs.length >= 2)).toBe(true);
    await Bun.sleep(100);
    expect(service.pings).toEqual(["c-ping"]);
    expect(seen.pongs).toEqual(["c-ping", "c-ping"]);
    client.terminate();
    proxy.stop();
    void upstream.stop(true);
  });

  test("a request the service dropped before answering goes once more only where that is safe", async () => {
    const fx = fixture([]);
    // The first connection is dropped once the request arrived, as a pod being replaced does; later ones answer.
    let connections = 0;
    const service = createServer((socket) => {
      connections += 1;
      const first = connections === 1;
      socket.on("error", () => undefined);
      socket.once("data", () => {
        if (first) socket.destroy();
        else socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
      });
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const erp = entry("erp", "erp", 7446);
    erp.upstream = `127.0.0.1:${(service.address() as AddressInfo).port}`;
    fx.setup.setHostnames([erp]);
    const get = await portApp(fx.setup, "erp").request("/a");
    expect([get.status, await get.text(), connections]).toEqual([200, "ok", 2]);
    // A POST may have reached the service, so it is not sent twice.
    connections = 0;
    const post = await portApp(fx.setup, "erp").request("/a", { method: "POST" });
    expect([post.status, connections]).toEqual([502, 1]);
    service.close();
  });

  test("dedicated ports proxy their service only", async () => {
    const fx = fixture([]);
    const upstream = echo();
    const erp = entry("erp", "erp", 7446);
    erp.upstream = upstream.address;
    fx.setup.setHostnames([erp]);
    const proxied = await body(await portApp(fx.setup, "erp").request("/a"));
    expect(proxied["path"]).toBe("/a");
    expect((proxied["headers"] as Record<string, string>)["host"]).toBe("203.0.113.7:7446");
    const gone = await portApp(fx.setup, "crm").request("/a");
    expect(gone.status).toBe(404);
    upstream.stop();
  });

  test("a client that leaves while the service is silent is not logged as a failed proxy", async () => {
    const fx = fixture([]);
    const arrived = Promise.withResolvers<void>();
    const silent = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch() {
        arrived.resolve();
        return new Promise<Response>(() => {});
      },
    });
    const erp = entry("erp", "erp", 7446);
    erp.upstream = `127.0.0.1:${silent.port}`;
    fx.setup.setHostnames([erp]);
    let log = "";
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      log += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
      return true;
    });
    try {
      const client = new AbortController();
      const answer = Promise.resolve(portApp(fx.setup, "erp").request(new Request("http://localhost/a", { signal: client.signal }))).catch(
        (error: unknown) => error,
      );
      await arrived.promise;
      client.abort();
      await answer;
    } finally {
      spy.mockRestore();
      await silent.stop(true);
    }
    // axum dropped the handler future of a client that left: no `service host proxy failed`.
    expect(log).not.toContain("service host proxy failed");
  });

  test("a slow upload is not cut: the service's time to answer starts once the body has gone to it", async () => {
    const fx = fixture([]);
    const saved = limits.responseMs;
    limits.responseMs = 1_000;
    // Reads the whole body, then answers with its length, or never while `silent` is set.
    let silent = false;
    const service = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const text = await request.text();
        return silent ? new Promise<Response>(() => {}) : new Response(String(text.length));
      },
    });
    const erp = entry("erp", "erp", 7446);
    erp.upstream = `127.0.0.1:${service.port}`;
    fx.setup.setHostnames([erp]);
    const proxy = serving(portApp(fx.setup, "erp"));
    /// Sends four chunks of 10 bytes, `gapMs` apart.
    const upload = async (gapMs: number): Promise<Response> => {
      const chunks = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let i = 0; i < 4; i++) {
            if (i > 0) await Bun.sleep(gapMs);
            controller.enqueue(new TextEncoder().encode("0123456789"));
          }
          controller.close();
        },
      });
      return await fetch(`http://127.0.0.1:${proxy.port}/up`, { method: "POST", body: chunks, duplex: "half" });
    };
    try {
      // The body takes three times the service's time to arrive.
      const started = performance.now();
      const slow = await upload(1_000);
      expect([slow.status, await slow.text()]).toEqual([200, "40"]);
      expect(performance.now() - started).toBeGreaterThanOrEqual(2_900);
      // A service that does not answer once it has the body is still given up on.
      silent = true;
      const given = await upload(0);
      expect(given.status).toBe(502);
      expect(((await body(given))["error"] as Record<string, unknown>)["code"]).toBe("service_unreachable");
    } finally {
      limits.responseMs = saved;
      proxy.stop();
      await service.stop(true);
    }
  }, 20_000);

  test("a body that stops moving is cut within the idle limit; one that keeps moving and a large one go through", async () => {
    const fx = fixture([]);
    const saved = { ...limits };
    limits.bodyIdleMs = 1_000;
    const service = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      maxRequestBodySize: Number.MAX_SAFE_INTEGER,
      async fetch(request) {
        return new Response(String((await request.arrayBuffer()).byteLength));
      },
    });
    const erp = entry("erp", "erp", 7446);
    erp.upstream = `127.0.0.1:${service.port}`;
    fx.setup.setHostnames([erp]);
    const proxy = serving(portApp(fx.setup, "erp"));
    const url = `http://127.0.0.1:${proxy.port}/up`;
    try {
      // One chunk, then nothing: the client neither sends more nor ends the body.
      let stalled: ReadableStreamDefaultController<Uint8Array> | undefined;
      const stopping = new ReadableStream<Uint8Array>({
        start(controller) {
          stalled = controller;
          controller.enqueue(new Uint8Array(10));
        },
      });
      const started = performance.now();
      const cut = await fetch(url, { method: "POST", body: stopping, duplex: "half" });
      const took = performance.now() - started;
      stalled?.error(new Error("done"));
      expect(cut.status).toBe(502);
      expect(((await body(cut))["error"] as Record<string, unknown>)["code"]).toBe("service_unreachable");
      expect(took).toBeGreaterThanOrEqual(900);
      expect(took).toBeLessThan(5_000);
      // Chunks 600 ms apart for 2.4 s: each one restarts the idle time, so the body goes through.
      const moving = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let i = 0; i < 5; i++) {
            if (i > 0) await Bun.sleep(600);
            controller.enqueue(new Uint8Array(10));
          }
          controller.close();
        },
      });
      const through = await fetch(url, { method: "POST", body: moving, duplex: "half" });
      expect([through.status, await through.text()]).toEqual([200, "50"]);
      // No size cap on the way through, as in v0.2.5: 24 MiB arrive whole.
      const large = await fetch(url, { method: "POST", body: new Uint8Array(24 * 1024 * 1024) });
      expect([large.status, await large.text()]).toEqual([200, String(24 * 1024 * 1024)]);
    } finally {
      Object.assign(limits, saved);
      proxy.stop();
      await service.stop(true);
    }
  }, 30_000);

  test("the registry is stored sorted and keeps ports", async () => {
    const found = await fixtureWithDb([]);
    if (found === undefined) return;
    const [fx, db] = found;
    try {
      const app = fx.setup.app();
      expect(await list(app)).toEqual([]);
      const [wiki] = await put(app, hostname("wiki", "wiki", undefined));
      const [erp, all] = await put(app, hostname("erp", "erp", undefined));
      expect([wiki.port, erp.port]).toEqual([7446, 7447]);
      expect(all.map((e) => e.service)).toEqual(["erp", "wiki"]);
      const [moved] = await put(app, hostname("erp", "books", undefined));
      expect([moved.port, moved.prefix]).toEqual([7447, "books"]);
      const taken = await rejected(() => put(app, hostname("crm", "books", undefined)));
      expect(code(taken)).toBe("hostname_taken");
      expect((await list(app)).length).toBe(2);
      const [removed, rest] = await del(app, "erp");
      expect(removed).toBe(true);
      expect(rest).toEqual([wiki]);
      const [again] = await del(app, "erp");
      expect(again).toBe(false);
      expect(await list(app)).toEqual([wiki]);
      const crm = await register(app, hostname("crm", "crm", 1024));
      expect(crm.port).toBe(1024);
      expect(await unregister(app, "crm")).toBe(true);
      expect(await unregister(app, "crm")).toBe(false);
      expect(fx.setup.hostnames().entries()).toEqual([]);
      await loadHostnames(fx.setup);
      expect(fx.setup.hostnames().entries()).toEqual([wiki]);
    } finally {
      await fx.cleanup();
      await db.drop();
    }
  });

  // `settings::get::<Vec<Entry>>` reads with `serde_json::from_value`.
  // Unknown keys are ignored, and an entry is also read from the sequence of its fields.
  // A port that is no u16 integer, a field of the wrong type, a missing field or any other shape is refused.
  test("stored entries are read as serde read them", () => {
    const good = { service: "erp", prefix: "erp", upstream: "10.0.0.5:8080", port: 7446 };
    expect(fromValue(EntriesSchema, [{ ...good, extra: true }])).toEqual([entry("erp", "erp", 7446)]);
    expect(fromValue(EntriesSchema, [["erp", "erp", "10.0.0.5:8080", 7446]])).toEqual([entry("erp", "erp", 7446)]);
    expect(accepted([good])).toBe(true);
    const { port: _port, ...portless } = good;
    const broken = [
      [{ ...good, port: f64(7446) }],
      [{ ...good, port: f64(1) }],
      [{ ...good, port: 70000 }],
      [{ ...good, port: -1 }],
      [{ ...good, port: "7446" }],
      [{ ...good, port: null }],
      [{ ...good, service: 1 }],
      [portless],
      [{ service: "erp", port: f64(1) }],
      [{ port: 1 }],
      [["erp"]],
      [["erp", "erp", "u", 1, 2]],
      [1],
      {},
      null,
    ];
    expect(broken.map(accepted)).toEqual(broken.map(() => false));
  });

  // `Entry::port` is a u16, so a float such as 7446.0 is refused even though core reads it as an F64.
  // The registry then fails to load with 500 internal_error, while an integer reads as before.
  test("a stored float port is refused as serde refused it", async () => {
    const found = await fixtureWithDb([]);
    if (found === undefined) return;
    const [fx, db] = found;
    try {
      const app = fx.setup.app();
      const store = (text: string) =>
        app
          .db()
          .sql.unsafe(
            "INSERT INTO omz.settings (key, value) VALUES ($1, $2::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
            [SETTING, text],
          );
      await store('[{"service":"erp","prefix":"erp","upstream":"10.0.0.5:8080","port":7446}]');
      expect(await list(app)).toEqual([entry("erp", "erp", 7446)]);
      await store('[{"service":"erp","prefix":"erp","upstream":"10.0.0.5:8080","port":7446.0}]');
      let error: unknown;
      try {
        await list(app);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(OmzError);
      expect((error as OmzError).status()).toBe(500);
      expect((error as OmzError).body().error.code).toBe("internal_error");
      expect((error as OmzError).cause).toBeInstanceOf(Error);
      // A write goes through the same read first, so it fails the same way and stores nothing.
      let refusedPut: unknown;
      try {
        await put(app, hostname("wiki", "wiki", undefined));
      } catch (caught) {
        refusedPut = caught;
      }
      expect(refusedPut).toBeInstanceOf(SetupError);
      expect((refusedPut as SetupError).toOmzError().body().error.code).toBe("internal_error");
    } finally {
      await fx.cleanup();
      await db.drop();
    }
  });
});
