//! The server's listeners include TLS with SNI and the ACME TLS-ALPN-01 challenge.
//! Plain HTTP serves service modules. TLS listens on the domain's port 443 and each service host's dedicated port.
//! All listeners drain gracefully at shutdown.
//!
//! The server's drain ends event streams at once and lets ordinary requests finish. WebSockets do not hold it.
//! Hooks such as the docs stop run next. Then every WebSocket still open gets 1001.
//!
//! TLS listeners accept raw TCP and read each ClientHello. The certificate resolver handles `acme-tls/1` challenges.
//! Rustls-equivalent refusals close rejected handshakes.
//! Clients offering `h2` get HTTP/2 and others HTTP/1.1, as rustls and hyper chose.
//! HTTP/1.1 connections pass to a loopback TLS server. The listener decrypts HTTP/2 itself for a loopback HTTP/2 server.
//! Listener context supplies the real peer and protocol, so requests never appear to come from loopback.

import net from "node:net";
import { createSecureContext, type SecureContext, TLSSocket } from "node:tls";

import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { Hono, type MiddlewareHandler } from "hono";

import { logger, onError, type OmzEnv, parseIpAddr, SocketAddr, websocket } from "../core/index.ts";
import { HTTP_1_1, HTTP_2, type HttpVersion } from "../core/ws.ts";
import { HEAD_ANSWERS } from "./compose.ts";
import { changesTo, isNone, isSome, joined, stopped, type Unsubscribe, Watch, type Watchable } from "../core/watch.ts";
import { FieldTrimmer } from "./h2fields.ts";

const log = logger("omz_server");

/// How long open requests may take to finish once a listener shuts down.
export const SHUTDOWN_GRACE_MS = 10_000;
/// The idle timeout is zero, matching hyper's unlimited wait. Server-sent events, long polls and WebSockets stay open.
export const IDLE_TIMEOUT_S = 0;
/// No server-wide body limit: each route enforces its own, as axum's extractors did.
export const MAX_REQUEST_BODY = Number.MAX_SAFE_INTEGER;
/// The most bytes a listener reads while waiting for a whole ClientHello.
const MAX_HELLO = 64 * 1024;
/// How long a new TLS connection may take to send its ClientHello (axum_server's TLS handshake timeout).
export const HANDSHAKE_TIMEOUT_MS = 10_000;
/// The close code every WebSocket gets when the server drains. 1001 is Going Away, as v0.2.5's docs sockets got it.
export const DRAIN_CLOSE_CODE = 1001;
/// The close reason that goes with [`DRAIN_CLOSE_CODE`]. v0.2.5's docs sockets got the same.
export const DRAIN_CLOSE_REASON = "server shutting down";
/// How often the drain checks whether ordinary requests are still in flight.
const QUIET_POLL_MS = 2;

/// The TCP peer of a request, the address in Rust's `IpAddr` display form.
export interface Peer {
  address: string;
  port: number;
}

/// Each request receives a Hono environment with Bun's server. Its methods delegate to the real server.
/// `requestIP` returns the real peer; `upgrade` returns false for HTTP/2.
/// The environment also exposes `server` for `hono/bun`, plus `peer` and `httpVersion` from hyper's `Request::version`.
/// The main router behind the hostnames front also gets `upgradeHeaders`, which the front adds to a `101`.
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

/// rustls selects the first protocol in [`ALPN_PROTOCOLS`] that appears in `offered`.
/// It returns `undefined` when the client sends no ALPN extension.
/// It returns `null` when the client offers no supported protocol; rustls sends a fatal alert.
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
  /// The server's drain: stops accepting and ends event streams, now and as they start.
  /// WebSockets close with 1001 once `sockets` resolves. What is left closes at `deadline`.
  drain(deadline: number, sockets: Promise<void>): void;
  /// How many ordinary requests are in flight. WebSockets do not count.
  readonly inFlight: number;
  /// Resolves once the listener has ended.
  readonly ended: Promise<void>;
}

/// Shuts down listeners started with the handle, like axum_server's `Handle`.
/// A listener started after shutdown begins stops immediately.
export class Handle {
  #grace: number | null = null;
  readonly #main: Handle | undefined;
  readonly #running = new Set<Listener>();
  /// The listeners of the handles that follow this one. Its drain waits for their requests too.
  readonly #followers = new Set<Listener>();
  readonly #hooks: Array<() => Promise<void>> = [];
  /// Resolves once the drain has run its hooks. WebSockets close then.
  readonly #hooksRan = Promise.withResolvers<void>();
  #listening: SocketAddr | undefined;
  readonly #waiting: Array<(addr: SocketAddr) => void> = [];

  /// A handle that follows `main`, for the listeners that come and go.
  /// The drain of `main` waits for their requests. Their WebSockets close only once the hooks of `main` have run.
  constructor(main?: Handle) {
    this.#main = main;
    if (main !== undefined) this.beforeSocketsClose(() => main.#hooksRan.promise);
  }

  /// Runs `hook` in the server's drain, after ordinary requests finish and before WebSockets close.
  /// v0.2.5 stopped docs at that point. The hooks run in turn within what is left of the grace.
  beforeSocketsClose(hook: () => Promise<void>): void {
    this.#hooks.push(hook);
  }

  /// Stops every listener: no new connections, open requests get `graceMs` to finish.
  gracefulShutdown(graceMs: number): void {
    if (this.#grace !== null) return;
    this.#grace = graceMs;
    for (const listener of Array.from(this.#running)) listener.shutdown(graceMs);
  }

  /// Stops every listener for the server's drain, in v0.2.5's order. Event streams end at once.
  /// Ordinary requests get `graceMs` to finish. WebSockets do not count, as hyper stopped counting an upgraded connection.
  /// Then the hooks run, and every WebSocket closes with 1001.
  drain(graceMs: number): void {
    if (this.#grace !== null) return;
    this.#grace = graceMs;
    const deadline = Date.now() + graceMs;
    for (const listener of Array.from(this.#running)) listener.drain(deadline, this.#hooksRan.promise);
    void this.#runHooks(deadline);
  }

  /// Waits for the ordinary requests of this handle and its followers, then runs the hooks, all by `deadline`.
  async #runHooks(deadline: number): Promise<void> {
    while (this.#inFlight() > 0 && Date.now() < deadline) await Bun.sleep(QUIET_POLL_MS);
    for (const hook of this.#hooks) {
      try {
        if (!(await within(hook(), deadline - Date.now()))) log.warn("a drain hook did not end within the grace");
      } catch (error) {
        log.warn("a drain hook failed", { error: errorText(error) });
      }
    }
    this.#hooksRan.resolve();
  }

  #inFlight(): number {
    let count = 0;
    for (const listener of this.#running) count += listener.inFlight;
    for (const listener of this.#followers) count += listener.inFlight;
    return count;
  }

  /// Stops every listener now.
  shutdown(): void {
    this.#grace = 0;
    this.#hooksRan.resolve();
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
    if (this.#main !== undefined) this.#main.#followers.add(listener);
    if (this.#listening === undefined) {
      this.#listening = listener.addr;
      for (const wake of this.#waiting.splice(0)) wake(listener.addr);
    }
    // A listener that starts this late has no connection to drain.
    if (this.#grace !== null) listener.shutdown(this.#grace);
  }

  /// @internal
  detach(listener: Listener): void {
    this.#running.delete(listener);
    if (this.#main !== undefined) this.#main.#followers.delete(listener);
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
    log.warn("cannot serve", { error: errorText(error), addr: addr.toString() });
  }
}

/// Plain HTTP for the service modules this server runs: on the loopback, and on K3s also where the pods reach
/// the daemon (`internalAddrs` of the services module).
export async function serveInternal(app: App, handle: Handle, addr: SocketAddr): Promise<void> {
  try {
    await serveOn(addr, app, { handle });
  } catch (error) {
    log.warn("cannot serve service modules", { error: errorText(error), addr: addr.toString() });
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
/// `options.addr` (0.0.0.0:443) is for tests. The port's handles follow `options.main`, the server's handle.
export async function serveDomain(
  domain: Watchable<string | undefined>,
  app: App,
  tls: Tls,
  stopping: Watchable<boolean>,
  options: { addr?: SocketAddr; upgradeHeaders?: UpgradeHeaders; main?: Handle } = {},
): Promise<void> {
  const addr = options.addr ?? SocketAddr.of("0.0.0.0", 443);
  while (await changesTo(domain, isSome, stopping)) {
    log.info("serving the domain", { addr: addr.toString() });
    const handle = new Handle(options.main);
    const server = listen(addr, app, tls, handle, options.upgradeHeaders);
    const removed = await changesTo(domain, isNone, stopping);
    if (removed) handle.gracefulShutdown(SHUTDOWN_GRACE_MS);
    else handle.drain(SHUTDOWN_GRACE_MS);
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
/// The ports bind on `options.host`, 0.0.0.0 by default. Their handles follow `options.main`, the server's handle.
export async function serveHostnames(
  entries: Watchable<readonly HostEntry[]>,
  portApp: (service: string) => App,
  tls: Tls,
  stopping: Watchable<boolean>,
  options: { host?: string; main?: Handle } = {},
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
      syncPorts(entries.get(), listening, portApp, tls, options.host, options.main);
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
    handle.drain(SHUTDOWN_GRACE_MS);
  }
}

/// Closes the ports of removed or moved service hosts and opens the ports of new ones.
/// The handles of new ports follow `main`.
export function syncPorts(
  wanted: readonly HostEntry[],
  listening: Listeners,
  portApp: (service: string) => App,
  tls: Tls,
  host = "0.0.0.0",
  main?: Handle,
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
      const handle = new Handle(main);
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

/// Waits for `trigger`, then drains: logs, flips the flag and calls [`Handle.drain`].
export async function drainAfter(trigger: Promise<void>, handle: Handle, stop: Watch<boolean>): Promise<void> {
  await trigger;
  log.info("shutting down");
  stop.send(true);
  handle.drain(SHUTDOWN_GRACE_MS);
}

/// What a listener logs for `error`: the runtime's message.
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The listeners.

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

/// A request environment exposes the server's methods and `requestIP`, which uses `resolve`.
/// It also includes `server`, `peer` and `httpVersion`.
/// HTTP/2 requests cannot upgrade; their `upgrade` call returns false.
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

/// Returns the GET response, including its body, for a HEAD request. The response is stored in [`HEAD_ANSWERS`].
/// Bun writes the HEAD response itself. It sets the exact `content-length` when known.
/// Bun cancels a stream after requesting at most one chunk. Hyper never polled a HEAD body.
/// Other answers go through `long`, which ends event streams at the drain.
function sent(request: Request, answer: Response | Promise<Response>, long: LongLived): Response | Promise<Response> {
  if (request.method !== "HEAD") {
    return answer instanceof Response ? long.watch(answer) : answer.then((response) => long.watch(response));
  }
  return Promise.resolve(answer).then((response) => {
    const full = HEAD_ANSWERS.get(request);
    HEAD_ANSWERS.delete(request);
    return full !== undefined && full.status === response.status ? full : response;
  });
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

/// The WebSockets and event streams of one listener, which the server's drain ends without waiting for them.
/// Bun's `stop(false)` waits for both, so each would hold the exit for the whole grace.
class LongLived {
  #streamsEnded = false;
  #socketsClosed = false;
  readonly #sockets = new Set<ServerWebSocket<never>>();
  readonly #streams = new Set<() => void>();

  /// The handler for the listener's Bun servers: core's [`websocket`], keeping count of the open sockets.
  readonly websocket: WebSocketHandler<never> = {
    ...websocket,
    open: (ws) => {
      this.#sockets.add(ws);
      const opened = websocket.open?.(ws);
      // This socket opened after the drain closed the others.
      // Bun delays the FIN of a socket closed inside `open` to its next timeout sweep, up to 4 s later.
      // So the close runs right after `open` returns.
      if (this.#socketsClosed) queueMicrotask(() => goAway(ws));
      return opened;
    },
    close: (ws, code, reason) => {
      this.#sockets.delete(ws);
      return websocket.close?.(ws, code, reason);
    },
  };

  /// Ends every event stream, now and as they start.
  endStreams(): void {
    this.#streamsEnded = true;
    for (const stop of Array.from(this.#streams)) stop();
  }

  /// Closes every WebSocket with 1001, now and as they open.
  closeSockets(): void {
    this.#socketsClosed = true;
    for (const ws of Array.from(this.#sockets)) goAway(ws);
  }

  /// `response` as it is, or for an event stream the same answer that ends cleanly at [`endStreams`].
  watch(response: Response): Response {
    if (!isEventStream(response)) return response;
    const body = response.body;
    if (body === null) return response;
    const reader = body.getReader();
    const { promise: ended, resolve } = Promise.withResolvers<null>();
    let over = false;
    const stop = (): void => {
      over = true;
      resolve(null);
    };
    if (this.#streamsEnded) stop();
    else this.#streams.add(stop);
    const forget = (): void => {
      this.#streams.delete(stop);
    };
    const watched = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = over ? null : await Promise.race([reader.read(), ended]);
        if (next !== null && !next.done) {
          controller.enqueue(next.value);
          return;
        }
        forget();
        controller.close();
        // The module's own stream is cancelled, as when the client goes away.
        if (next === null) void reader.cancel().catch(() => undefined);
      },
      cancel(reason) {
        forget();
        return reader.cancel(reason);
      },
    });
    return new Response(watched, response);
  }
}

/// Whether `response` is a server-sent event stream.
function isEventStream(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/event-stream");
}

/// Closes `ws` with the drain's close frame.
function goAway(ws: ServerWebSocket<never>): void {
  ws.close(DRAIN_CLOSE_CODE, DRAIN_CLOSE_REASON);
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
    private readonly long: LongLived,
  ) {
    this.ended = new Promise((resolve) => {
      this.#end = resolve;
    });
  }

  static bind(addr: SocketAddr, app: App, upgradeHeaders?: UpgradeHeaders): PlainListener {
    const long = new LongLived();
    const server = Bun.serve({
      hostname: addr.ip,
      port: addr.port,
      idleTimeout: IDLE_TIMEOUT_S,
      maxRequestBodySize: MAX_REQUEST_BODY,
      websocket: long.websocket,
      fetch(request, bun) {
        const self = bun as Server<unknown>;
        const resolve = (r: Request): Peer | undefined => directPeer(self, r);
        return sent(request, app.fetch(request, envFor(self, resolve, resolve(request), upgradeHeaders)), long);
      },
    }) as Server<unknown>;
    return new PlainListener(SocketAddr.of(addr.ip, server.port ?? addr.port), server, long);
  }

  get inFlight(): number {
    return this.server.pendingRequests;
  }

  shutdown(graceMs: number): void {
    if (this.#stopping) {
      if (graceMs === 0) void this.server.stop(true).catch(() => undefined);
      return;
    }
    this.#stopping = true;
    this.#finish(Date.now() + graceMs);
  }

  drain(deadline: number, sockets: Promise<void>): void {
    if (this.#stopping) return;
    this.#stopping = true;
    this.long.endStreams();
    // This stops accepting and closes idle connections. Its promise also waits for the WebSockets.
    void this.server.stop(false).catch(() => undefined);
    this.#finish(deadline, sockets);
  }

  /// Closes the WebSockets once `sockets` resolves, when given. Then the server stops by `deadline`.
  #finish(deadline: number, sockets?: Promise<void>): void {
    void (async () => {
      if (sockets !== undefined) {
        await sockets;
        this.long.closeSockets();
      }
      await drainServers([this.server], deadline - Date.now());
    })()
      .catch((error: unknown) => log.warn("a listener failed", { error: errorText(error) }))
      .finally(() => this.#end());
  }
}

/// TLS listeners accept raw TCP on the public address. They read each ClientHello.
/// The resolver handles ACME challenges.
///
/// The resolver selects the certificate that rustls would serve.
/// The listener passes the connection to a loopback TLS server using that certificate.
///
/// Resolver matching handles lowercased names, wildcards, and the pinned certificate for addresses and unknown names.
/// Bun's own SNI matching is not used.
///
/// ALPN picks the protocol with rustls' preference. The listener refuses hellos without a supported protocol, as rustls did.
/// HTTP/2 runs on Bun's own implementation, behind a TLS layer the listener holds.
class TlsListener implements Listener {
  readonly ended: Promise<void>;
  #end: () => void = () => {};
  #closing = false;
  readonly #long = new LongLived();
  #addr: SocketAddr;
  /// The loopback servers of each certificate in use, by certificate and key.
  readonly #servers = new Map<string, Loopback>();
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
      for (const server of listener.#allServers()) void server.stop(true).catch(() => undefined);
      throw error;
    }
    listener.#front.on("error", (error) => log.warn("a listener failed", { error: errorText(error) }));
    const bound = listener.#front.address();
    if (bound !== null && typeof bound === "object") listener.#addr = SocketAddr.of(addr.ip, bound.port);
    return listener;
  }

  get inFlight(): number {
    let count = 0;
    for (const server of this.#allServers()) count += server.pendingRequests;
    return count;
  }

  shutdown(graceMs: number): void {
    if (this.#closing) {
      if (graceMs === 0) this.#forceClose();
      return;
    }
    this.#stopAccepting();
    this.#finish(Date.now() + graceMs);
  }

  drain(deadline: number, sockets: Promise<void>): void {
    if (this.#closing) return;
    this.#stopAccepting();
    this.#long.endStreams();
    // This closes idle connections and sends GOAWAY. Its promise also waits for the WebSockets.
    for (const server of this.#allServers()) void server.stop(false).catch(() => undefined);
    this.#finish(deadline, sockets);
  }

  #stopAccepting(): void {
    this.#closing = true;
    this.#unsubscribe();
    this.#front.close();
    for (const socket of this.#pending) socket.destroy();
    this.#pending.clear();
  }

  /// Closes the WebSockets once `sockets` resolves, when given.
  /// Then the servers stop and the passed-on connections deliver what is left, all by `deadline`.
  #finish(deadline: number, sockets?: Promise<void>): void {
    void (async () => {
      try {
        if (sockets !== undefined) {
          await sockets;
          this.#long.closeSockets();
        }
        await drainServers(this.#allServers(), deadline - Date.now());
        // Let the passed-on connections deliver what the loopback servers last sent.
        await within(this.#allClosed(), deadline - Date.now());
      } catch (error) {
        log.warn("a listener failed", { error: errorText(error) });
      } finally {
        this.#forceClose();
        this.#end();
      }
    })();
  }

  #allServers(): Server<unknown>[] {
    return [...[...this.#servers.values()].flatMap((loopback) => [loopback.h1, loopback.h2]), ...this.#draining];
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

  /// The loopback servers for `pair`, started on first use.
  #serverFor(pair: PemPair): Loopback {
    const key = pairKey(pair);
    const running = this.#servers.get(key);
    if (running !== undefined) return running;
    const server = this.#loopback(pair);
    this.#servers.set(key, server);
    return server;
  }

  /// The loopback servers for `pair`, each on a port of its own.
  ///
  /// HTTP/1.1 and hellos without ALPN go to a Bun TLS server with the certificate.
  /// HTTP/2 goes to a cleartext Bun server with `http2: true` after the listener decrypts it.
  ///
  /// Bun's HTTP/2 resets a stream whose header value starts or ends with a space or tab (RFC 9113 §8.2.1).
  /// hyper's h2 took such values, so the listener trims them on the way in, as Fetch's `Headers` would.
  ///
  /// Each stream uses the same `fetch` handler, and a client reset aborts `request.signal` and cancels the response body.
  /// `stop(false)` sends GOAWAY while open streams finish.
  /// The request's `:authority` appears in the `host` header and `request.url`.
  #loopback(pair: PemPair): Loopback {
    const passedOn = (server: Server<unknown>, request: Request, version: HttpVersion): Passed | undefined => {
      const ip = server.requestIP(request);
      if (ip === null) return undefined;
      // A connection that did not come through the listener is a local process on the loopback.
      return this.#peers.get(`${ip.address}|${ip.port}`) ?? { peer: peerOf(ip.address, ip.port), httpVersion: version };
    };
    const app = this.app;
    const upgradeHeaders = this.upgradeHeaders;
    const long = this.#long;
    const h1 = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: pair.cert, key: pair.key },
      // For its ALPN answer: Bun picks `http/1.1` from an offer only with HTTP/2 on. Offers with `h2` never come here.
      http2: true,
      idleTimeout: IDLE_TIMEOUT_S,
      maxRequestBodySize: MAX_REQUEST_BODY,
      websocket: long.websocket,
      fetch(request, bun) {
        const self = bun as Server<unknown>;
        const passed = passedOn(self, request, HTTP_1_1);
        const resolve = (r: Request): Peer | undefined => passedOn(self, r, HTTP_1_1)?.peer;
        return sent(request, app.fetch(request, envFor(self, resolve, passed?.peer, upgradeHeaders, passed?.httpVersion)), long);
      },
    }) as Server<unknown>;
    let h2: Server<unknown>;
    try {
      h2 = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        http2: true,
        idleTimeout: IDLE_TIMEOUT_S,
        maxRequestBodySize: MAX_REQUEST_BODY,
        websocket: long.websocket,
        fetch(request, bun) {
          const self = bun as Server<unknown>;
          const passed = passedOn(self, request, HTTP_2);
          // Bun names a cleartext request `http:`, but the client spoke TLS to the listener.
          const secure = new Request(`https:${request.url.slice(request.url.indexOf(":") + 1)}`, request);
          const resolve = (r: Request): Peer | undefined => passedOn(self, r === secure ? request : r, HTTP_2)?.peer;
          return sent(secure, app.fetch(secure, envFor(self, resolve, passed?.peer, upgradeHeaders, passed?.httpVersion)), long);
        },
      }) as Server<unknown>;
    } catch (error) {
      void h1.stop(true).catch(() => undefined);
      throw error;
    }
    return { h1, h2, context: createSecureContext({ cert: pair.cert, key: pair.key }) };
  }

  /// After certificate rotation, servers for retired certificates finish open connections, then stop.
  #prune(): void {
    if (this.#closing) return;
    const table = this.tls.resolver.sniTable();
    const inUse = new Set([table.fallback, ...table.names].map(pairKey));
    for (const [key, loopback] of this.#servers) {
      if (inUse.has(key)) continue;
      this.#servers.delete(key);
      for (const server of [loopback.h1, loopback.h2]) {
        this.#draining.add(server);
        void server
          .stop(false)
          .catch((error: unknown) => log.warn("a listener failed", { error: errorText(error) }))
          .finally(() => this.#draining.delete(server));
      }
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

  /// Describes the result for rustls: an ACME challenge, a refusal, or the resolved certificate and protocol.
  /// Non-ClientHello bytes go to the pinned certificate's server, where TLS refuses them.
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
      log.warn("cannot pick a certificate", { error: errorText(error) });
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
    let loopback: Loopback;
    try {
      loopback = this.#serverFor(pair);
    } catch (error) {
      log.warn("cannot serve a certificate", { error: errorText(error), addr: this.#addr.toString() });
      socket.destroy();
      return;
    }
    // A client offering h2 speaks HTTP/2, as rustls preferred it.
    if (protocol === "h2") this.#decrypt(socket, first, { peer, httpVersion: HTTP_2 }, loopback);
    else this.#pass(socket, first, { peer, httpVersion: HTTP_1_1 }, loopback.h1);
  }

  /// Decrypts the HTTP/2 connection `socket`, whose first bytes were `first`, with the certificate of `loopback`.
  /// Its cleartext goes to the loopback HTTP/2 server, each header block through a [`FieldTrimmer`].
  /// Bun's own TLS would hand the stream to its HTTP/2 code, which resets a request with a padded header value.
  // KEEP(H2: Bun 1.4.3 resets HTTP/2 streams whose header values start or end with a space or tab, and hyper did not;
  // evidence server/src/server/http2.test.ts)
  #decrypt(socket: net.Socket, first: Buffer, entry: Passed, loopback: Loopback): void {
    if (this.#closing || socket.destroyed) {
      socket.destroy();
      return;
    }
    socket.unshift(first);
    const clear = new TLSSocket(socket, { isServer: true, secureContext: loopback.context, ALPNProtocols: ["h2"] });
    const upstream = net.connect({ host: "127.0.0.1", port: loopback.h2.port ?? 0 });
    this.#open.add(socket);
    let key: string | undefined;
    const close = (): void => {
      clear.destroy();
      socket.destroy();
      upstream.destroy();
    };
    for (const stream of [socket, clear, upstream]) stream.on("error", close);
    socket.once("close", () => {
      this.#open.delete(socket);
      clear.destroy();
      upstream.destroy();
      if (this.#open.size === 0) for (const wake of this.#idle.splice(0)) wake();
    });
    clear.once("close", () => socket.destroy());
    upstream.once("close", () => {
      if (key !== undefined && this.#peers.get(key) === entry) this.#peers.delete(key);
      // Nothing more comes from the server: deliver what is buffered, then close.
      if (clear.writableFinished) {
        socket.destroy();
      } else {
        clear.once("finish", () => socket.destroy());
        if (!clear.writableEnded) clear.end();
      }
    });
    upstream.once("connect", () => {
      key = `${upstream.localAddress ?? "127.0.0.1"}|${upstream.localPort ?? 0}`;
      this.#peers.set(key, entry);
      socket.setNoDelay(true);
      upstream.setNoDelay(true);
      const fields = new FieldTrimmer();
      clear.on("data", (chunk: Buffer) => {
        let room = true;
        for (const part of fields.push(chunk)) room = upstream.write(part) && room;
        if (!room) clear.pause();
      });
      upstream.on("drain", () => clear.resume());
      clear.once("end", () => upstream.end());
      upstream.pipe(clear, { end: false });
    });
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

/// The loopback servers of one certificate.
interface Loopback {
  /// HTTP/1.1 over Bun's TLS with the certificate.
  h1: Server<unknown>;
  /// Cleartext HTTP/2 for the connections the listener decrypts itself.
  h2: Server<unknown>;
  /// The certificate as node:tls takes it, for those connections.
  context: SecureContext;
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
