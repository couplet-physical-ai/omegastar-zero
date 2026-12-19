//! The server's listeners: TLS with SNI and the ACME TLS-ALPN-01 challenge, plain HTTP for service modules,
//! the domain's port 443 and the dedicated port of each service host, all drained gracefully on shutdown.
//!
//! A TLS listener accepts raw TCP itself: it reads the ClientHello, hands an `acme-tls/1` challenge to the
//! certificate resolver, refuses what rustls refused, and passes every other connection on to a TLS server of its
//! own on the loopback, which speaks HTTP/2 to clients that offer `h2` and HTTP/1.1 to the rest, as rustls and
//! hyper did. That server learns the real peer and the protocol from the listener, so requests never look like
//! they come from the loopback.

import net from "node:net";
import { constants } from "node:os";

import type { Server } from "bun";
import { Hono, type MiddlewareHandler } from "hono";

import { logger, onError, type OmzEnv, parseIpAddr, SocketAddr, websocket } from "../core/index.ts";
import { HTTP_1_1, HTTP_2, type HttpVersion } from "../core/ws.ts";
import { changesTo, isNone, isSome, joined, stopped, type Unsubscribe, Watch, type Watchable } from "./watch.ts";

const log = logger("omz_server");

/// How long open requests may take to finish once a listener shuts down.
export const SHUTDOWN_GRACE_MS = 10_000;
/// Seconds a connection may stay quiet: 0, no limit (hyper had none), so server-sent events, long polls and
/// WebSockets stay open.
export const IDLE_TIMEOUT_S = 0;
/// No server-wide body limit: each route enforces its own, as axum's extractors did.
export const MAX_REQUEST_BODY = Number.MAX_SAFE_INTEGER;
/// The most bytes a listener reads while waiting for a whole ClientHello.
const MAX_HELLO = 64 * 1024;
/// How long a new TLS connection may take to send its ClientHello (axum_server's TLS handshake timeout).
export const HANDSHAKE_TIMEOUT_MS = 10_000;

/// The TCP peer of a request, the address in Rust's `IpAddr` display form.
export interface Peer {
  address: string;
  port: number;
}

/// The Hono env of every request: Bun's server for this request (its methods delegate to the real server;
/// `requestIP` answers the real peer; `upgrade` answers false over HTTP/2), plus `server` (itself, for
/// `hono/bun`), `peer`, `httpVersion` (what hyper's `Request::version` said) and, on the listeners that serve
/// the main router behind the hostnames front, `upgradeHeaders` (what that front adds to a `101`).
export type ServeEnv = Server<unknown> & {
  readonly server: ServeEnv;
  readonly peer: Peer | undefined;
  readonly httpVersion: HttpVersion;
  readonly upgradeHeaders?: () => Record<string, string>;
};

/// Headers the layers outside the app put on its answers, for the `101`s Bun writes itself.
export type UpgradeHeaders = () => Record<string, string>;

/// How a listener serves: TLS (else plain HTTP), the handle that shuts it down, and the `101` headers.
export interface ServeOptions {
  tls?: Tls;
  handle?: Handle;
  upgradeHeaders?: UpgradeHeaders;
}

/// What a listener serves: a Hono app or anything with the same `fetch`.
export interface App {
  fetch(request: Request, env: ServeEnv): Response | Promise<Response>;
}

/// A PEM certificate chain and its key.
export interface PemPair {
  cert: string;
  key: string;
}

/// The certificate for one name the client may ask for (SNI).
export interface NamedPem extends PemPair {
  serverName: string;
}

/// Every certificate a TLS listener serves: `fallback` (the pinned one) for addresses and unknown names.
export interface SniTable {
  fallback: PemPair;
  names: NamedPem[];
}

/// What a listener needs to know of a ClientHello.
export interface ClientHelloInfo {
  /// The SNI host name, lowercased; absent without SNI or for an address.
  serverName?: string;
  alpn: string[];
  /// The SNI extension named no valid DNS name, which rustls refuses.
  invalidServerName?: true;
}

/// The certificate resolver of setup's TLS identity, as the listeners use it.
export interface CertResolver {
  /// The pair rustls would serve to a hello naming `serverName` and offering `alpn`.
  resolve(serverName: string | undefined, alpn: readonly string[]): PemPair | undefined;
  /// Every certificate in use: the pinned one and the ones served by name.
  sniTable(): SniTable;
  /// Calls `listener` whenever the certificates change.
  onChange(listener: () => void): Unsubscribe;
  /// Takes a TLS-ALPN-01 hello on `raw` (whose first bytes are `first`): answers true, false for other hellos.
  answerAcme(raw: net.Socket, first: Buffer, hello: ClientHelloInfo): boolean;
}

/// rustls' fatal `illegal_parameter` alert, for an SNI extension without one valid DNS name.
export const ILLEGAL_PARAMETER_ALERT = Uint8Array.of(0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x2f);
/// rustls' fatal `access_denied` alert, when no certificate resolves.
export const ACCESS_DENIED_ALERT = Uint8Array.of(0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x31);
/// rustls' fatal `no_application_protocol` alert, when the client offers ALPN protocols but none of the server's.
export const NO_APPLICATION_PROTOCOL_ALERT = Uint8Array.of(0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x78);

/// The ALPN protocols of the server's rustls config, in its order of preference.
export const ALPN_PROTOCOLS: readonly string[] = ["h2", "http/1.1", "acme-tls/1"];

/// The protocol rustls picks for a client offering `offered`: the first of [`ALPN_PROTOCOLS`] it offers;
/// `undefined` when it sends no ALPN extension, `null` when it offers none of them (a fatal alert).
export function chooseAlpn(offered: readonly string[]): string | null | undefined {
  if (offered.length === 0) return undefined;
  return ALPN_PROTOCOLS.find((ours) => offered.includes(ours)) ?? null;
}

/// A TLS listener's identity: the resolver and the ClientHello parser.
export interface Tls {
  resolver: CertResolver;
  /// The hello in `buf`; `"incomplete"` when more bytes are needed, `null` when it is no ClientHello.
  parseClientHello(buf: Uint8Array): ClientHelloInfo | "incomplete" | null;
}

/// A running listener.
interface Listener {
  /// The address it is bound to.
  readonly addr: SocketAddr;
  /// Stops accepting, lets open requests finish for up to `graceMs`, then closes what is left.
  shutdown(graceMs: number): void;
  /// Resolves once the listener has ended.
  readonly ended: Promise<void>;
}

/// Shuts down the listeners started with it, like axum_server's `Handle`. A listener started after a
/// shutdown was asked for stops at once.
export class Handle {
  #grace: number | null = null;
  readonly #running = new Set<Listener>();
  #listening: SocketAddr | undefined;
  readonly #waiting: Array<(addr: SocketAddr) => void> = [];

  /// Stops every listener: no new connections, open requests get `graceMs` to finish.
  gracefulShutdown(graceMs: number): void {
    if (this.#grace !== null) return;
    this.#grace = graceMs;
    for (const listener of Array.from(this.#running)) listener.shutdown(graceMs);
  }

  /// Stops every listener now.
  shutdown(): void {
    this.#grace = 0;
    for (const listener of Array.from(this.#running)) listener.shutdown(0);
  }

  /// The address of the first listener bound with this handle, once there is one.
  listening(): Promise<SocketAddr> {
    if (this.#listening !== undefined) return Promise.resolve(this.#listening);
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  /// @internal
  attach(listener: Listener): void {
    this.#running.add(listener);
    if (this.#listening === undefined) {
      this.#listening = listener.addr;
      for (const wake of this.#waiting.splice(0)) wake(listener.addr);
    }
    if (this.#grace !== null) listener.shutdown(this.#grace);
  }

  /// @internal
  detach(listener: Listener): void {
    this.#running.delete(listener);
  }
}

/// Serves `app` on `addr` (with TLS when `tls` is given) until `handle` shuts it down.
/// Throws when it cannot listen.
export async function serveOn(addr: SocketAddr, app: App, options: ServeOptions = {}): Promise<void> {
  const handle = options.handle ?? new Handle();
  const listener =
    options.tls === undefined
      ? PlainListener.bind(addr, app, options.upgradeHeaders)
      : await TlsListener.bind(addr, app, options.tls, options.upgradeHeaders);
  handle.attach(listener);
  try {
    await listener.ended;
  } finally {
    handle.detach(listener);
  }
}

/// Serves `app` over TLS on `addr` until `handle` shuts it down; a failure is logged.
export async function listen(
  addr: SocketAddr,
  app: App,
  tls: Tls,
  handle: Handle,
  upgradeHeaders?: UpgradeHeaders,
): Promise<void> {
  try {
    await serveOn(addr, app, { tls, handle, upgradeHeaders });
  } catch (error) {
    log.warn("cannot serve", { error: ioErrorText(error), addr: addr.toString() });
  }
}

/// Plain HTTP for the service modules this server runs: on the loopback, and on K3s also where the pods reach
/// the daemon (`internalAddrs` of the services module).
export async function serveInternal(app: App, handle: Handle, addr: SocketAddr): Promise<void> {
  try {
    await serveOn(addr, app, { handle });
  } catch (error) {
    log.warn("cannot serve service modules", { error: ioErrorText(error), addr: addr.toString() });
  }
}

/// `app` with `layer` on top, as an outermost axum layer: the layer sees each request first, with the peer set,
/// and hands the rest to `app` unchanged.
export function layered(app: App, layer: MiddlewareHandler<OmzEnv>): Hono<OmzEnv> {
  const outer = new Hono<OmzEnv>();
  outer.onError(onError);
  outer.use("*", async (c, next) => {
    c.set("peer", (c.env as ServeEnv | undefined)?.peer);
    await next();
  });
  outer.use("*", layer);
  outer.all("*", (c) => app.fetch(c.req.raw, c.env as ServeEnv));
  return outer;
}

/// Serves on port 443 too while the server has a domain: browsers and the certificate authority connect there.
/// `options.addr` (0.0.0.0:443) is for tests.
export async function serveDomain(
  domain: Watchable<string | undefined>,
  app: App,
  tls: Tls,
  stopping: Watchable<boolean>,
  options: { addr?: SocketAddr; upgradeHeaders?: UpgradeHeaders } = {},
): Promise<void> {
  const addr = options.addr ?? SocketAddr.of("0.0.0.0", 443);
  while (await changesTo(domain, isSome, stopping)) {
    log.info("serving the domain", { addr: addr.toString() });
    const handle = new Handle();
    const server = listen(addr, app, tls, handle, options.upgradeHeaders);
    const removed = await changesTo(domain, isNone, stopping);
    handle.gracefulShutdown(SHUTDOWN_GRACE_MS);
    await joined(server);
    if (!removed) return;
  }
}

/// A service host as the listeners see it: the service and its dedicated port.
export interface HostEntry {
  service: string;
  port: number;
}

/// The dedicated port listener of each service host: its port and handle.
export type Listeners = Map<string, [number, Handle]>;

/// Serves each service host on its dedicated port, following the registry.
export async function serveHostnames(
  entries: Watchable<readonly HostEntry[]>,
  portApp: (service: string) => App,
  tls: Tls,
  stopping: Watchable<boolean>,
  host = "0.0.0.0",
): Promise<void> {
  const listening: Listeners = new Map();
  let changed = false;
  let stop = false;
  let wake: (() => void) | undefined;
  const unsubscribe = entries.subscribe(() => {
    changed = true;
    wake?.();
  });
  // The registry's sender is gone: nothing changes any more.
  const unwatch =
    entries instanceof Watch
      ? entries.onClose(() => {
          stop = true;
          wake?.();
        })
      : () => {};
  const done = new AbortController();
  void stopped(stopping, done.signal).then(() => {
    if (done.signal.aborted) return;
    stop = true;
    wake?.();
  });
  try {
    for (;;) {
      changed = false;
      syncPorts(entries.get(), listening, portApp, tls, host);
      await new Promise<void>((resolve) => {
        wake = resolve;
        if (changed || stop) resolve();
      });
      wake = undefined;
      if (stop) break;
    }
  } finally {
    unsubscribe();
    unwatch();
    done.abort();
  }
  for (const [port, handle] of listening.values()) {
    log.info("closing a service host port", { port });
    handle.gracefulShutdown(SHUTDOWN_GRACE_MS);
  }
}

/// Closes the ports of removed or moved service hosts and opens the ports of new ones.
export function syncPorts(
  wanted: readonly HostEntry[],
  listening: Listeners,
  portApp: (service: string) => App,
  tls: Tls,
  host = "0.0.0.0",
): void {
  for (const [service, [port, handle]] of Array.from(listening)) {
    const keep = wanted.some((entry) => entry.service === service && entry.port === port);
    if (!keep) {
      handle.gracefulShutdown(SHUTDOWN_GRACE_MS);
      listening.delete(service);
    }
  }
  for (const entry of wanted) {
    if (!listening.has(entry.service)) {
      const handle = new Handle();
      const app = portApp(entry.service);
      const addr = SocketAddr.of(host, entry.port);
      log.info("serving a service host port", { service: entry.service, addr: addr.toString() });
      void listen(addr, app, tls, handle);
      listening.set(entry.service, [entry.port, handle]);
    }
  }
}

/// SIGTERM or SIGINT, once; `remove` stops listening for them.
export function shutdownSignals(): { received: Promise<void>; remove(): void } {
  const { promise: received, resolve: handler } = Promise.withResolvers<void>();
  process.on("SIGTERM", handler);
  process.on("SIGINT", handler);
  return {
    received,
    remove() {
      process.off("SIGTERM", handler);
      process.off("SIGINT", handler);
    },
  };
}

/// A handle for the listeners that live as long as the server, and the drain flag for those that come and go.
/// Both switch when `trigger` resolves.
export function drainOn(trigger: Promise<void>): { handle: Handle; stopping: Watch<boolean> } {
  const handle = new Handle();
  const stopping = new Watch(false);
  void drainAfter(trigger, handle, stopping);
  return { handle, stopping };
}

/// Waits for `trigger`, then drains: logs, flips the flag and shuts the handle's listeners down gracefully.
export async function drainAfter(trigger: Promise<void>, handle: Handle, stop: Watch<boolean>): Promise<void> {
  await trigger;
  log.info("shutting down");
  stop.send(true);
  handle.gracefulShutdown(SHUTDOWN_GRACE_MS);
}

/// How Rust's `io::Error` prints the OS errors a listener meets: `Address already in use (os error 98)`.
export function ioErrorText(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  if (typeof code === "string") {
    const text = (process.platform === "darwin" ? DARWIN[code] : undefined) ?? LINUX[code];
    const errno = (constants.errno as Record<string, number | undefined>)[code];
    if (text !== undefined && errno !== undefined) return `${text} (os error ${errno})`;
  }
  return error instanceof Error ? error.message : String(error);
}

const LINUX: Readonly<Record<string, string>> = {
  EADDRINUSE: "Address already in use",
  EADDRNOTAVAIL: "Cannot assign requested address",
  EACCES: "Permission denied",
  EPERM: "Operation not permitted",
  EAFNOSUPPORT: "Address family not supported by protocol",
  EINVAL: "Invalid argument",
  EMFILE: "Too many open files",
  ENFILE: "Too many open files in system",
  ENOBUFS: "No buffer space available",
  ENOMEM: "Cannot allocate memory",
};

const DARWIN: Readonly<Record<string, string>> = {
  EADDRNOTAVAIL: "Can't assign requested address",
  EAFNOSUPPORT: "Address family not supported by protocol family",
};

// ---- the listeners --------------------------------------------------------------------------------------

/// A peer in the form the request context carries.
function peerOf(address: string | undefined, port: number | undefined): Peer | undefined {
  if (address === undefined || port === undefined) return undefined;
  return { address: parseIpAddr(address) ?? address, port };
}

/// The peer of a request on a connection Bun accepted itself.
function directPeer(server: Server<unknown>, request: Request): Peer | undefined {
  const ip = server.requestIP(request);
  return ip === null ? undefined : peerOf(ip.address, ip.port);
}

/// The env of one request: `server`'s methods, `requestIP` answering `resolve`, plus `server`, `peer` and
/// `httpVersion`. An HTTP/2 request cannot be upgraded: its `upgrade` answers false.
function envFor(
  server: Server<unknown>,
  resolve: (request: Request) => Peer | undefined,
  peer: Peer | undefined,
  upgradeHeaders: UpgradeHeaders | undefined,
  httpVersion: HttpVersion = HTTP_1_1,
): ServeEnv {
  const requestIP = (request: Request): Bun.SocketAddress | null => {
    const found = resolve(request);
    if (found === undefined) return null;
    return { address: found.address, port: found.port, family: found.address.includes(":") ? "IPv6" : "IPv4" };
  };
  const env: ServeEnv = new Proxy(server, {
    get(target, prop) {
      if (prop === "server") return env;
      if (prop === "peer") return peer;
      if (prop === "httpVersion") return httpVersion;
      if (prop === "requestIP") return requestIP;
      if (prop === "upgradeHeaders") return upgradeHeaders;
      if (prop === "upgrade" && httpVersion === HTTP_2) return notUpgradable;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
    has(target, prop) {
      if (prop === "upgradeHeaders") return upgradeHeaders !== undefined;
      return prop === "server" || prop === "peer" || prop === "httpVersion" || Reflect.has(target, prop);
    },
  }) as ServeEnv;
  return env;
}

/// `upgrade` of an HTTP/2 request: hyper had no upgrade for it (the server does not enable extended CONNECT).
function notUpgradable(): boolean {
  return false;
}

/// Whether `work` ends within `ms`.
async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, ms));
  });
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/// Stops `servers` gracefully, and for good once `graceMs` has passed.
async function drainServers(servers: Server<unknown>[], graceMs: number): Promise<void> {
  if (await within(Promise.all(servers.map((server) => server.stop(false))), graceMs)) return;
  await Promise.all(servers.map((server) => server.stop(true)));
}

/// Plain HTTP straight from Bun.
class PlainListener implements Listener {
  readonly ended: Promise<void>;
  #end: () => void = () => {};
  #stopping = false;

  private constructor(
    readonly addr: SocketAddr,
    private readonly server: Server<unknown>,
  ) {
    this.ended = new Promise((resolve) => {
      this.#end = resolve;
    });
  }

  static bind(addr: SocketAddr, app: App, upgradeHeaders?: UpgradeHeaders): PlainListener {
    const server = Bun.serve({
      hostname: addr.ip,
      port: addr.port,
      idleTimeout: IDLE_TIMEOUT_S,
      maxRequestBodySize: MAX_REQUEST_BODY,
      websocket,
      fetch(request, bun) {
        const self = bun as Server<unknown>;
        const resolve = (r: Request): Peer | undefined => directPeer(self, r);
        return app.fetch(request, envFor(self, resolve, resolve(request), upgradeHeaders));
      },
    }) as Server<unknown>;
    return new PlainListener(SocketAddr.of(addr.ip, server.port ?? addr.port), server);
  }

  shutdown(graceMs: number): void {
    if (this.#stopping) {
      if (graceMs === 0) void this.server.stop(true).catch(() => undefined);
      return;
    }
    this.#stopping = true;
    void drainServers([this.server], graceMs)
      .catch((error: unknown) => log.warn("a listener failed", { error: ioErrorText(error) }))
      .finally(() => this.#end());
  }
}

/// TLS: raw TCP on the address. The listener reads each ClientHello, hands ACME challenges to the resolver, asks
/// the resolver which certificate rustls would serve, and passes the connection on to a loopback TLS server
/// holding just that certificate. So the choice is the resolver's exactly (lowercased names, wildcards, the
/// pinned certificate for addresses and unknown names), and Bun's own SNI matching plays no part.
/// The loopback servers speak HTTP/2 too (Bun's own, picked by ALPN with the server's preference, as rustls did);
/// the listener refuses a hello that offers none of the server's protocols, as rustls did.
class TlsListener implements Listener {
  readonly ended: Promise<void>;
  #end: () => void = () => {};
  #closing = false;
  #addr: SocketAddr;
  /// A loopback TLS server per certificate in use, by certificate and key.
  readonly #servers = new Map<string, Server<unknown>>();
  /// Loopback servers whose certificate went out of use, finishing their connections.
  readonly #draining = new Set<Server<unknown>>();
  /// The real peer and the protocol of each connection to the loopback servers, by the connection's local address.
  readonly #peers = new Map<string, Passed>();
  /// Connections still sending their ClientHello, and connections passed on.
  readonly #pending = new Set<net.Socket>();
  readonly #open = new Set<net.Socket>();
  readonly #idle: Array<() => void> = [];
  readonly #front: net.Server;
  readonly #unsubscribe: Unsubscribe;

  private constructor(
    addr: SocketAddr,
    private readonly app: App,
    private readonly tls: Tls,
    private readonly upgradeHeaders: UpgradeHeaders | undefined,
  ) {
    this.#addr = addr;
    this.ended = new Promise((resolve) => {
      this.#end = resolve;
    });
    // The pinned certificate's server starts at once, so a certificate Bun cannot load fails the bind.
    this.#serverFor(tls.resolver.sniTable().fallback);
    this.#front = net.createServer((socket) => this.#accept(socket));
    this.#unsubscribe = tls.resolver.onChange(() => this.#prune());
  }

  get addr(): SocketAddr {
    return this.#addr;
  }

  static async bind(addr: SocketAddr, app: App, tls: Tls, upgradeHeaders?: UpgradeHeaders): Promise<TlsListener> {
    const listener = new TlsListener(addr, app, tls, upgradeHeaders);
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error): void => reject(error);
        listener.#front.once("error", failed);
        listener.#front.listen({ host: addr.ip, port: addr.port }, () => {
          listener.#front.off("error", failed);
          resolve();
        });
      });
    } catch (error) {
      listener.#unsubscribe();
      for (const server of listener.#servers.values()) void server.stop(true).catch(() => undefined);
      throw error;
    }
    listener.#front.on("error", (error) => log.warn("a listener failed", { error: ioErrorText(error) }));
    const bound = listener.#front.address();
    if (bound !== null && typeof bound === "object") listener.#addr = SocketAddr.of(addr.ip, bound.port);
    return listener;
  }

  shutdown(graceMs: number): void {
    if (this.#closing) {
      if (graceMs === 0) this.#forceClose();
      return;
    }
    this.#closing = true;
    this.#unsubscribe();
    this.#front.close();
    for (const socket of this.#pending) socket.destroy();
    this.#pending.clear();
    const deadline = Date.now() + graceMs;
    void (async () => {
      try {
        await drainServers(this.#allServers(), graceMs);
        // Let the passed-on connections deliver what the loopback servers last sent.
        await within(this.#allClosed(), deadline - Date.now());
      } catch (error) {
        log.warn("a listener failed", { error: ioErrorText(error) });
      } finally {
        this.#forceClose();
        this.#end();
      }
    })();
  }

  #allServers(): Server<unknown>[] {
    return [...this.#servers.values(), ...this.#draining];
  }

  /// Resolves once no passed-on connection is open.
  #allClosed(): Promise<void> {
    if (this.#open.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#idle.push(resolve);
    });
  }

  #forceClose(): void {
    for (const server of this.#allServers()) void server.stop(true).catch(() => undefined);
    for (const socket of this.#open) socket.destroy();
    this.#open.clear();
  }

  /// The loopback server for `pair`, started on first use.
  #serverFor(pair: PemPair): Server<unknown> {
    const key = pairKey(pair);
    const running = this.#servers.get(key);
    if (running !== undefined) return running;
    const server = this.#loopback(pair);
    this.#servers.set(key, server);
    return server;
  }

  /// A loopback TLS server for `pair`, on a port of its own, speaking HTTP/2 and HTTP/1.1.
  ///
  /// HTTP/2 is Bun's own `http2: true` (marked experimental in Bun 1.4.3, which this was built and tested on):
  /// it picks `h2` by ALPN when the client offers it, before `http/1.1`, as rustls did, keeps Bun's default
  /// SETTINGS, answers every stream through the same `fetch`, aborts `request.signal` and cancels the response
  /// body when the client resets a stream, and sends GOAWAY on `stop(false)` while open streams finish. A request
  /// carries its `:authority` as the `host` header and in `request.url`.
  #loopback(pair: PemPair): Server<unknown> {
    const passedOn = (server: Server<unknown>, request: Request): Passed | undefined => {
      const ip = server.requestIP(request);
      if (ip === null) return undefined;
      // A connection that did not come through the listener is a local process on the loopback.
      return this.#peers.get(`${ip.address}|${ip.port}`) ?? { peer: peerOf(ip.address, ip.port), httpVersion: HTTP_1_1 };
    };
    const app = this.app;
    const upgradeHeaders = this.upgradeHeaders;
    return Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: pair.cert, key: pair.key },
      http2: true,
      idleTimeout: IDLE_TIMEOUT_S,
      maxRequestBodySize: MAX_REQUEST_BODY,
      websocket,
      fetch(request, bun) {
        const self = bun as Server<unknown>;
        const passed = passedOn(self, request);
        const resolve = (r: Request): Peer | undefined => passedOn(self, r)?.peer;
        return app.fetch(request, envFor(self, resolve, passed?.peer, upgradeHeaders, passed?.httpVersion));
      },
    }) as Server<unknown>;
  }

  /// The certificates changed: servers of certificates no longer in use finish their connections and stop.
  #prune(): void {
    if (this.#closing) return;
    const table = this.tls.resolver.sniTable();
    const inUse = new Set([table.fallback, ...table.names].map(pairKey));
    for (const [key, server] of this.#servers) {
      if (inUse.has(key)) continue;
      this.#servers.delete(key);
      this.#draining.add(server);
      void server
        .stop(false)
        .catch((error: unknown) => log.warn("a listener failed", { error: ioErrorText(error) }))
        .finally(() => this.#draining.delete(server));
    }
  }

  #accept(socket: net.Socket): void {
    if (this.#closing) {
      socket.destroy();
      return;
    }
    const peer = peerOf(socket.remoteAddress, socket.remotePort);
    this.#pending.add(socket);
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS);
    const forget = (): void => {
      clearTimeout(timer);
      this.#pending.delete(socket);
    };
    socket.on("error", () => socket.destroy());
    socket.once("close", forget);
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      size += chunk.length;
      const first = chunks.length === 1 ? chunk : Buffer.concat(chunks);
      let hello: ClientHelloInfo | "incomplete" | null;
      try {
        hello = this.tls.parseClientHello(first);
      } catch {
        hello = null;
      }
      if (hello === "incomplete" && size < MAX_HELLO) return;
      socket.pause();
      socket.off("data", onData);
      socket.off("close", forget);
      forget();
      this.#decide(socket, first, hello === "incomplete" ? null : hello, peer);
    };
    socket.on("data", onData);
  }

  /// What rustls would do with the hello: the ACME challenge, a refusal, or the resolved certificate and the
  /// protocol. Bytes that are no ClientHello go to the pinned certificate's server, whose TLS refuses them.
  #decide(socket: net.Socket, first: Buffer, hello: ClientHelloInfo | null, peer: Peer | undefined): void {
    let pair: PemPair | undefined;
    let protocol: string | null | undefined;
    try {
      if (hello === null) {
        pair = this.tls.resolver.sniTable().fallback;
      } else {
        if (this.tls.resolver.answerAcme(socket, first, hello)) return;
        if (hello.invalidServerName === true) {
          refuse(socket, ILLEGAL_PARAMETER_ALERT);
          return;
        }
        pair = this.tls.resolver.resolve(hello.serverName, hello.alpn);
        protocol = chooseAlpn(hello.alpn);
      }
    } catch (error) {
      log.warn("cannot pick a certificate", { error: ioErrorText(error) });
      socket.destroy();
      return;
    }
    if (pair === undefined) {
      refuse(socket, ACCESS_DENIED_ALERT);
      return;
    }
    if (protocol === null) {
      refuse(socket, NO_APPLICATION_PROTOCOL_ALERT);
      return;
    }
    let server: Server<unknown>;
    try {
      server = this.#serverFor(pair);
    } catch (error) {
      log.warn("cannot serve a certificate", { error: ioErrorText(error), addr: this.#addr.toString() });
      socket.destroy();
      return;
    }
    // The loopback server prefers h2 as rustls did, so a client offering it speaks HTTP/2.
    this.#pass(socket, first, { peer, httpVersion: protocol === "h2" ? HTTP_2 : HTTP_1_1 }, server);
  }

  /// Passes `socket`, whose first bytes were `first`, on to the loopback `server`.
  #pass(socket: net.Socket, first: Buffer, entry: Passed, server: Server<unknown>): void {
    if (this.#closing || socket.destroyed) {
      socket.destroy();
      return;
    }
    const upstream = net.connect({ host: "127.0.0.1", port: server.port ?? 0 });
    this.#open.add(socket);
    let key: string | undefined;
    const close = (): void => {
      socket.destroy();
      upstream.destroy();
    };
    socket.on("error", close);
    upstream.on("error", close);
    socket.once("close", () => {
      this.#open.delete(socket);
      upstream.destroy();
      if (this.#open.size === 0) for (const wake of this.#idle.splice(0)) wake();
    });
    upstream.once("close", () => {
      if (key !== undefined && this.#peers.get(key) === entry) this.#peers.delete(key);
      // Nothing more comes from the server: deliver what is buffered, then close.
      if (socket.writableFinished) {
        socket.destroy();
      } else {
        socket.once("finish", () => socket.destroy());
        if (!socket.writableEnded) socket.end();
      }
    });
    upstream.once("connect", () => {
      key = `${upstream.localAddress ?? "127.0.0.1"}|${upstream.localPort ?? 0}`;
      this.#peers.set(key, entry);
      socket.setNoDelay(true);
      upstream.setNoDelay(true);
      upstream.write(first);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
  }
}

/// What the listener knows of a connection it passed on: the real peer and the protocol the client gets.
interface Passed {
  peer: Peer | undefined;
  httpVersion: HttpVersion;
}

/// Sends a fatal alert and closes, as rustls refuses a handshake.
function refuse(socket: net.Socket, alert: Uint8Array): void {
  socket.once("finish", () => socket.destroy());
  socket.end(alert);
}

/// The identity of a certificate and key.
function pairKey(pair: PemPair): string {
  return `${pair.cert}\u0000${pair.key}`;
}
