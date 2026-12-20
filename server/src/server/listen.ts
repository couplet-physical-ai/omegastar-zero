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
//!
//! Under systemd, every listener keeps its socket in the file descriptor store, and the next process serves that socket.
//! A plain listener on such a kept socket passes its connections on to a loopback server, as the TLS listeners do.

import { closeSync } from "node:fs";
import net from "node:net";
import { createSecureContext, type SecureContext, TLSSocket } from "node:tls";

import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { Hono, type MiddlewareHandler } from "hono";
import ipaddr from "ipaddr.js";

import { logger, onError, type OmzEnv, parseIpAddr, SocketAddr, websocket } from "../core/index.ts";
import { HTTP_1_1, HTTP_2, type HttpVersion } from "../core/ws.ts";
import { HEAD_ANSWERS } from "./compose.ts";
import { changesTo, isNone, isSome, joined, stopped, type Unsubscribe, Watch, type Watchable } from "../core/watch.ts";
import { FieldTrimmer, goawayFrame, MAX_STREAM_ID, ServerFrames } from "./h2fields.ts";
import { type Listener as ListeningSocket, listenersOf } from "../lib/update/handover.ts";
import { LISTEN_FDNAME } from "../lib/update/systemd.ts";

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
  /// A listening socket to serve on instead of binding `addr`. Without it, a listener takes the socket systemd
  /// kept for its address and port, when there is one ([`takeInherited`]).
  fd?: number;
}

/// How long the `systemd-notify` child that stores the sockets may run.
const NOTIFY_TIMEOUT_MS = 5_000;

/// How long a drain waits for connections passed on just before it to send their first request.
/// Bun's `stop(false)` closes a connection with no request in flight at once.
/// A client that just connected sees that as a failure.
export const FIRST_REQUEST_GRACE_MS = 2_000;

/// How long a drain waits, after its first GOAWAY, for HTTP/2 clients to close their connections before the servers stop.
/// A client closes once its open streams end, so this only runs out for one that keeps an idle connection.
export const H2_GOAWAY_WAIT_MS = 1_000;

/// The listening sockets systemd passed to this process from its file descriptor store (`LISTEN_PID`, `LISTEN_FDS`,
/// `LISTEN_FDNAMES`; fds from 3), each with the address and port it listens on. Read once; the variables are removed
/// so child processes do not take them for theirs.
let inherited: ListeningSocket[] | undefined;
/// The fds of [`inherited`] a listener took.
const claimed = new Set<number>();
/// The sockets this process keeps in the store, by fd.
const stored = new Map<number, ListeningSocket>();
/// systemd's notification socket, kept for the store's messages and removed from the environment so children do not
/// send to it.
let notifySocket: string | undefined;

export function inheritedSockets(env: NodeJS.ProcessEnv = process.env, pid = process.pid): readonly ListeningSocket[] {
  if (inherited !== undefined) return inherited;
  inherited = [];
  notifySocket = env["NOTIFY_SOCKET"];
  delete env["NOTIFY_SOCKET"];
  const count = Number(env["LISTEN_FDS"] ?? "0");
  if (env["LISTEN_PID"] === String(pid) && Number.isInteger(count) && count > 0) {
    const names = (env["LISTEN_FDNAMES"] ?? "").split(":");
    const sockets = ownListeners();
    for (let i = 0; i < count; i += 1) {
      const fd = 3 + i;
      if (names[i] !== LISTEN_FDNAME) continue;
      const socket = sockets.find((one) => one.fd === fd);
      if (socket === undefined) {
        log.warn("a stored socket is no TCP listener; dropped", { fd });
        closeFd(fd);
        continue;
      }
      inherited.push(socket);
      stored.set(fd, socket);
    }
  }
  delete env["LISTEN_PID"];
  delete env["LISTEN_FDS"];
  delete env["LISTEN_FDNAMES"];
  for (const socket of inherited) detachQuietly(socket.fd);
  return inherited;
}

/// `SOL_SOCKET` and `SO_DETACH_REUSEPORT_BPF` (Linux 5.3), the same numbers on x86_64 and aarch64.
const SOL_SOCKET = 1;
const SO_DETACH_REUSEPORT_BPF = 68;

let setsockopt: ((fd: number, level: number, name: number, value: Int32Array) => number) | undefined;

/// Removes the reuseport program from the listening socket `fd`, and answers whether it had one.
/// At the switch from v0.2.5, setup's handover gives each kept socket a twin,
/// with a program that sends every new connection to the twin.
/// Once the old server's socket is closed the program has no effect, but it stays on the socket across restarts.
/// A socket that later joined the port with `SO_REUSEPORT` would then take every connection.
/// A socket without a program, or an older kernel, changes nothing.
export function detachSteering(fd: number): boolean {
  setsockopt ??= loadSetsockopt();
  return setsockopt(fd, SOL_SOCKET, SO_DETACH_REUSEPORT_BPF, new Int32Array([0])) === 0;
}

// KEEP(H1: removing a reuseport program has no Node or Bun API; bun:ffi is Bun's own)
function loadSetsockopt(): (fd: number, level: number, name: number, value: Int32Array) => number {
  const libc = dlopen("libc.so.6", {
    setsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  });
  return (fd, level, name, value) => libc.symbols.setsockopt(fd, level, name, ptr(value), value.byteLength);
}

/// [`detachSteering`] for a socket the server took over.
/// The old server is gone by then, so the socket is alone on its port.
function detachQuietly(fd: number): void {
  try {
    if (detachSteering(fd)) log.info("a kept socket no longer steers its connections", { fd });
  } catch (error) {
    log.debug("cannot look for a reuseport program on a kept socket", { fd, error: errorText(error) });
  }
}

/// The stored listening socket for `addr`, once: the listener that serves the address and port takes it.
/// A socket matches by its address as bytes. The wildcard address matches a wildcard socket only.
export function takeInherited(addr: SocketAddr): number | undefined {
  const socket = socketAt(inheritedSockets().filter((one) => !claimed.has(one.fd)), addr);
  if (socket === undefined) return undefined;
  claimed.add(socket.fd);
  return socket.fd;
}

/// The socket among `sockets` that listens on `addr`: the same port and address.
/// For the wildcard address, a wildcard socket of either family is taken when no socket has the same bytes.
function socketAt(sockets: Iterable<ListeningSocket>, addr: SocketAddr): ListeningSocket | undefined {
  const wanted = bytesOf(addr.ip);
  const everywhere = wanted.length > 0 && wanted.every((byte) => byte === 0);
  let wildcard: ListeningSocket | undefined;
  for (const socket of sockets) {
    if (socket.port !== addr.port) continue;
    if (socket.address.length === wanted.length && socket.address.every((byte, i) => byte === wanted[i])) return socket;
    if (everywhere && socket.everywhere) wildcard ??= socket;
  }
  return wildcard;
}

/// The bytes of `ip` (4 or 16), or none when it is no address.
function bytesOf(ip: string): number[] {
  try {
    return ipaddr.parse(ip).toByteArray();
  } catch {
    return [];
  }
}

/// Closes the stored sockets no listener took.
/// Their service host or domain went away, or the configured address changed.
/// They leave the store, so their port refuses connections as a closed port does.
/// Otherwise the port would queue connections for nobody.
export async function closeUnclaimedSockets(): Promise<void> {
  let dropped = false;
  for (const socket of inheritedSockets()) {
    if (claimed.has(socket.fd)) continue;
    claimed.add(socket.fd);
    stored.delete(socket.fd);
    closeFd(socket.fd);
    dropped = true;
    const address = ipaddr.fromByteArray([...socket.address]).toString();
    log.info("no listener serves a stored port any more; it closes", { address, port: socket.port });
  }
  if (dropped) await restore();
}

/// Hands `socket` to systemd's file descriptor store (when the server runs under systemd).
async function store(socket: ListeningSocket): Promise<void> {
  stored.set(socket.fd, socket);
  await notify(["FDSTORE=1", `FDNAME=${LISTEN_FDNAME}`], [socket.fd]);
}

/// Takes the socket of `addr` out of the store: every stored socket leaves it and the others come back.
async function unstore(addr: SocketAddr): Promise<void> {
  const socket = socketAt(stored.values(), addr);
  if (socket === undefined) return;
  stored.delete(socket.fd);
  await restore();
}

/// Replaces the store's sockets with the ones this process serves now.
async function restore(): Promise<void> {
  await notify(["FDSTOREREMOVE=1", `FDNAME=${LISTEN_FDNAME}`], []);
  if (stored.size > 0) await notify(["FDSTORE=1", `FDNAME=${LISTEN_FDNAME}`], [...stored.keys()]);
}

/// Stores every socket this process serves again, once the drop-in that allows the store is in place.
/// That is the first start after an update from a release that did not write it.
/// systemd skips sockets it holds already.
export async function storeListeners(): Promise<void> {
  if (stored.size > 0) await notify(["FDSTORE=1", `FDNAME=${LISTEN_FDNAME}`], [...stored.keys()]);
}

let notifyWarned = false;

/// `systemd-notify` with `fds` passed along (as its fds 3, 4, …). Only under systemd; a failure is logged once.
// KEEP(H1: sd_notify FDSTORE needs SCM_RIGHTS, which Bun cannot send, and every npm package is a native addon; evidence server/src/server/listen.test.ts)
async function notify(fields: string[], fds: number[]): Promise<void> {
  inheritedSockets();
  if (!underSystemd()) return;
  try {
    const child = Bun.spawn(
      ["systemd-notify", ...fds.map((_, i) => `--fd=${3 + i}`), ...fields],
      {
        stdio: ["ignore", "ignore", "pipe", ...fds],
        env: { ...process.env, NOTIFY_SOCKET: notifySocket ?? "/run/systemd/notify" },
        timeout: NOTIFY_TIMEOUT_MS,
      },
    );
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(`systemd-notify exited ${code}: ${err.trim()}`);
  } catch (error) {
    if (!notifyWarned) log.warn("cannot hand the listening sockets to systemd", { error: errorText(error) });
    notifyWarned = true;
  }
}

function closeFd(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Closed already.
  }
}

/// The listening TCP sockets among this process's fds, with their addresses (none where `/proc` cannot tell).
function ownListeners(): ListeningSocket[] {
  try {
    return listenersOf(process.pid);
  } catch {
    return [];
  }
}

/// After a listener bound a socket of its own on `addr`: stores it, so the next process serves it.
function storeBound(addr: SocketAddr): void {
  if (!underSystemd() || socketAt(stored.values(), addr) !== undefined) return;
  const socket = socketAt(ownListeners(), addr);
  if (socket !== undefined) void store(socket);
}

/// Whether this process is the server's systemd service (systemd sets `INVOCATION_ID`; the service runs as root),
/// the only case where it hands its sockets to systemd.
function underSystemd(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["INVOCATION_ID"] !== undefined && env["INVOCATION_ID"] !== "" && process.getuid?.() === 0;
}

/// A port bound as soon as the process starts, before the database and setup.
/// Connections that arrive while the server boots wait in it, with their bytes kept in the socket.
/// The listener serves them when it takes the port over.
interface Early {
  server: net.Server;
  waiting: net.Socket[];
  inherited: boolean;
}
/// The ports bound early, by address and port.
const early = new Map<string, Early>();

/// Binds `addr` now, for [`serveOn`] to take over later.
/// It takes the socket systemd passed for the address and port, or binds a socket of its own.
/// A restart then refuses connections only while the process starts, not while it boots.
/// Otherwise the listener binds the port and reports why it could not.
export async function listenEarly(addr: SocketAddr): Promise<void> {
  if (addr.port === 0 || early.has(addr.toString())) return;
  const fd = takeInherited(addr);
  const waiting: net.Socket[] = [];
  const server = net.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    waiting.push(socket);
  });
  try {
    await listenFront(server, addr, fd);
  } catch (error) {
    if (fd !== undefined) claimed.delete(fd);
    // The listener binds the port later and fails as it always did, with the same error.
    log.debug("cannot bind the port early; the listener binds it", { addr: addr.toString(), error: errorText(error) });
    return;
  }
  early.set(addr.toString(), { server, waiting, inherited: fd !== undefined });
  if (fd === undefined) storeBound(addr);
}

/// Makes `server` listen on the socket `fd`, or on `addr` without one.
function listenFront(server: net.Server, addr: SocketAddr, fd: number | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(fd === undefined ? { host: addr.ip, port: addr.port } : { fd }, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/// Closes the ports bound early that no listener took, with the connections waiting in them.
/// The server did not start: it frees the port as a failed start always did.
export function closeEarly(): void {
  for (const [key, pre] of early) {
    early.delete(key);
    for (const socket of pre.waiting.splice(0)) socket.destroy();
    pre.server.close();
  }
}

/// The process ends, after a SIGTERM or SIGINT. Its listening sockets then stay in systemd's store for the next one.
let ending = false;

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

  /// Resolves once every listener of this handle and of the handles that follow it has ended, or after `ms`.
  /// After a drain, the process waits for this before [`shutdown`]: one listener may still be serving a connection
  /// it accepted just before the drain, while another has ended already.
  async ended(ms: number): Promise<void> {
    const listeners = new Set([...this.#running, ...this.#followers]);
    await within(Promise.all(Array.from(listeners, (listener) => listener.ended)), ms);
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
  const fd = options.fd ?? takeInherited(addr);
  const listener =
    options.tls === undefined
      ? await PlainListener.bind(addr, app, options.upgradeHeaders, fd)
      : await TlsListener.bind(addr, app, options.tls, options.upgradeHeaders, { fd });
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
  // The process ends: its listening sockets stay in systemd's store for the next one.
  void trigger.then(() => {
    ending = true;
  });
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

/// The connections a listener accepted itself and passed on to its loopback servers.
/// A loopback server sees each of them come from the loopback.
/// The hop keeps the real peer and protocol of each, by the local address of its connection to the loopback server.
/// The TLS listeners pass every connection on, and so does a plain listener on a socket systemd kept.
class Hop {
  /// The real peer and the protocol of each connection to the loopback servers, by the connection's local address.
  readonly #peers = new Map<string, Passed>();
  /// Connections passed on and still open.
  readonly #open = new Set<net.Socket>();
  readonly #idle: Array<() => void> = [];
  /// Connections passed on whose connection to the loopback server is not open yet.
  #connecting = 0;
  readonly #connectWaiters: Array<() => void> = [];
  /// Connections passed on that have not sent a request yet, by their loopback key.
  readonly #unrequested = new Set<string>();
  readonly #requestWaiters: Array<() => void> = [];
  /// The loopback servers are stopping: nothing more is passed on to them.
  stopped = false;

  /// What the listener knows of the connection `request` came on to the loopback `server`.
  /// A connection that did not come through the listener is a local process on the loopback.
  passed(server: Server<unknown>, request: Request, version: HttpVersion): Passed | undefined {
    const ip = server.requestIP(request);
    if (ip === null) return undefined;
    const key = `${ip.address}|${ip.port}`;
    this.#requested(key);
    return this.#peers.get(key) ?? { peer: peerOf(ip.address, ip.port), httpVersion: version };
  }

  /// The `fetch` of a loopback HTTP/1.1 server: `app` sees each request with its real peer.
  fetch(
    app: App,
    upgradeHeaders: UpgradeHeaders | undefined,
    long: LongLived,
  ): (request: Request, bun: Server<never>) => Response | Promise<Response> {
    return (request, bun) => {
      const self = bun as Server<unknown>;
      const passed = this.passed(self, request, HTTP_1_1);
      const resolve = (r: Request): Peer | undefined => this.passed(self, r, HTTP_1_1)?.peer;
      return sent(request, app.fetch(request, envFor(self, resolve, passed?.peer, upgradeHeaders, passed?.httpVersion)), long);
    };
  }

  /// Passes `socket` on to the loopback `server`, with `first`, the bytes read from it already, ahead of the rest.
  pass(socket: net.Socket, first: Buffer | undefined, entry: Passed, server: Server<unknown>): void {
    if (this.stopped || socket.destroyed) {
      socket.destroy();
      return;
    }
    const upstream = this.connect(socket, server.port ?? 0, entry, true);
    const close = (): void => {
      socket.destroy();
      upstream.destroy();
    };
    socket.on("error", close);
    upstream.on("error", close);
    upstream.once("close", () => {
      // Nothing more comes from the server: deliver what is buffered, then close.
      if (socket.writableFinished) {
        socket.destroy();
      } else {
        socket.once("finish", () => socket.destroy());
        if (!socket.writableEnded) socket.end();
      }
    });
    upstream.once("connect", () => {
      if (first !== undefined) upstream.write(first);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
  }

  /// The connection to the loopback server on `port` for `socket`, which came from `entry`.
  /// Requests on it find `entry` once it is open. `socket` counts as open until it closes.
  /// With `firstRequest`, the drain lets it send its first request ([`firstRequests`]).
  connect(socket: net.Socket, port: number, entry: Passed, firstRequest: boolean): net.Socket {
    const upstream = net.connect({ host: "127.0.0.1", port });
    this.#connecting += 1;
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      this.#connecting -= 1;
      if (this.#connecting === 0) for (const wake of this.#connectWaiters.splice(0)) wake();
    };
    upstream.once("connect", settle);
    upstream.once("close", settle);
    this.#open.add(socket);
    let key: string | undefined;
    socket.once("close", () => {
      this.#open.delete(socket);
      upstream.destroy();
      if (this.#open.size === 0) for (const wake of this.#idle.splice(0)) wake();
    });
    upstream.once("connect", () => {
      key = `${upstream.localAddress ?? "127.0.0.1"}|${upstream.localPort ?? 0}`;
      this.#peers.set(key, entry);
      if (firstRequest) this.#unrequested.add(key);
      socket.setNoDelay(true);
      upstream.setNoDelay(true);
    });
    upstream.once("close", () => {
      if (key === undefined) return;
      this.#requested(key);
      if (this.#peers.get(key) === entry) this.#peers.delete(key);
    });
    return upstream;
  }

  /// Resolves once every connection passed on is connected to its loopback server, or failed to connect.
  connected(): Promise<void> {
    if (this.#connecting === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#connectWaiters.push(resolve);
    });
  }

  /// Resolves once every connection passed on has sent a request (or closed).
  firstRequests(): Promise<void> {
    if (this.#unrequested.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#requestWaiters.push(resolve);
    });
  }

  /// The connection with loopback key `key` sent a request (or closed).
  #requested(key: string): void {
    if (this.#unrequested.delete(key) && this.#unrequested.size === 0) {
      for (const wake of this.#requestWaiters.splice(0)) wake();
    }
  }

  /// The rest of a drain, once the connections accepted before it are passed on.
  /// With `sockets` (the server's drain), the servers close idle connections now and WebSockets close once it resolves.
  /// Open requests finish by `deadline`. Then the passed-on connections deliver what the servers last sent.
  async finish(servers: () => Server<unknown>[], long: LongLived, deadline: number, sockets?: Promise<void>): Promise<void> {
    if (sockets !== undefined) {
      // This closes idle connections and sends GOAWAY. Its promise also waits for the WebSockets.
      for (const server of servers()) void server.stop(false).catch(() => undefined);
      await sockets;
      long.closeSockets();
    }
    await drainServers(servers(), deadline - Date.now());
    // Let the passed-on connections deliver what the loopback servers last sent.
    await within(this.#allClosed(), deadline - Date.now());
  }

  /// Resolves once no passed-on connection is open.
  #allClosed(): Promise<void> {
    if (this.#open.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#idle.push(resolve);
    });
  }

  /// Closes every passed-on connection now.
  destroyAll(): void {
    for (const socket of this.#open) socket.destroy();
    this.#open.clear();
  }
}

/// Plain HTTP from Bun, bound to the listener's address.
/// On a socket systemd kept, the listener accepts the connections itself and passes them on to a loopback Bun server,
/// as the TLS listeners do ([`Hop`]). Bun cannot serve on a socket it did not bind.
class PlainListener implements Listener {
  readonly ended: Promise<void>;
  #end: () => void = () => {};
  #stopping = false;

  private constructor(
    readonly addr: SocketAddr,
    private readonly server: Server<unknown>,
    private readonly long: LongLived,
    /// On a kept socket: the server accepting on it, and the hop to `server`.
    private readonly kept?: { front: net.Server; hop: Hop },
  ) {
    this.ended = new Promise((resolve) => {
      this.#end = resolve;
    });
  }

  /// Binds `addr` and keeps the socket for the next process, or serves on the listening socket `fd` when given.
  static async bind(addr: SocketAddr, app: App, upgradeHeaders?: UpgradeHeaders, fd?: number): Promise<PlainListener> {
    const long = new LongLived();
    if (fd !== undefined) return PlainListener.#onKept(addr, app, upgradeHeaders, long, fd);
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
    const bound = SocketAddr.of(addr.ip, server.port ?? addr.port);
    storeBound(bound);
    return new PlainListener(bound, server, long);
  }

  /// Accepts on the listening socket `fd` and passes each connection on to a loopback server.
  static async #onKept(
    addr: SocketAddr,
    app: App,
    upgradeHeaders: UpgradeHeaders | undefined,
    long: LongLived,
    fd: number,
  ): Promise<PlainListener> {
    const hop = new Hop();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: IDLE_TIMEOUT_S,
      maxRequestBodySize: MAX_REQUEST_BODY,
      websocket: long.websocket,
      fetch: hop.fetch(app, upgradeHeaders, long),
    }) as Server<unknown>;
    const front = net.createServer((socket: net.Socket) => {
      hop.pass(socket, undefined, { peer: peerOf(socket.remoteAddress, socket.remotePort), httpVersion: HTTP_1_1 }, server);
    });
    try {
      await listenFront(front, addr, fd);
    } catch (error) {
      void server.stop(true).catch(() => undefined);
      throw error;
    }
    front.on("error", (error) => log.warn("a listener failed", { error: errorText(error) }));
    log.info("serving on the socket systemd kept", { addr: addr.toString(), fd });
    const bound = front.address();
    const port = bound !== null && typeof bound === "object" ? bound.port : addr.port;
    return new PlainListener(SocketAddr.of(addr.ip, port), server, long, { front, hop });
  }

  get inFlight(): number {
    return this.server.pendingRequests;
  }

  shutdown(graceMs: number): void {
    if (this.#stopping) {
      if (graceMs === 0) this.#forceClose();
      return;
    }
    this.#stopAccepting();
    this.#finish(Date.now() + graceMs);
  }

  drain(deadline: number, sockets: Promise<void>): void {
    if (this.#stopping) return;
    this.#stopAccepting();
    this.long.endStreams();
    // Bound to the address, this stops accepting and closes idle connections. Its promise also waits for the WebSockets.
    if (this.kept === undefined) void this.server.stop(false).catch(() => undefined);
    this.#finish(deadline, sockets);
  }

  #stopAccepting(): void {
    this.#stopping = true;
    // When the server drains, systemd keeps the socket, and connections wait in it for the next process.
    // A listener that stops while the server keeps running takes its socket out of the store, so the port closes.
    if (!ending) void unstore(this.addr);
    this.kept?.front.close();
  }

  /// Closes the WebSockets once `sockets` resolves, when given. Then the server stops by `deadline`.
  #finish(deadline: number, sockets?: Promise<void>): void {
    const kept = this.kept;
    void (async () => {
      if (kept !== undefined) {
        await this.#passOnAccepted(kept.hop, deadline);
        await kept.hop.finish(() => [this.server], this.long, deadline, sockets);
        return;
      }
      if (sockets !== undefined) {
        await sockets;
        this.long.closeSockets();
      }
      await drainServers([this.server], deadline - Date.now());
    })()
      .catch((error: unknown) => log.warn("a listener failed", { error: errorText(error) }))
      .finally(() => {
        if (kept !== undefined) this.#forceClose();
        this.#end();
      });
  }

  /// Lets the connections accepted before the drain reach the loopback server and send their first request.
  /// Bun's `stop(false)` closes a connection with no request in flight.
  /// A client that just connected sees that as a failure.
  async #passOnAccepted(hop: Hop, deadline: number): Promise<void> {
    await within(hop.connected(), Math.min(FIRST_REQUEST_GRACE_MS, deadline - Date.now()));
    hop.stopped = true;
    await within(hop.firstRequests(), Math.min(FIRST_REQUEST_GRACE_MS, deadline - Date.now()));
  }

  #forceClose(): void {
    void this.server.stop(true).catch(() => undefined);
    this.kept?.hop.destroyAll();
  }
}

/// TLS listeners accept raw TCP on the public address. They read each ClientHello.
/// The resolver handles ACME challenges.
///
/// The resolver selects the certificate that rustls would serve.
/// The listener passes the connection to a loopback TLS server using that certificate ([`Hop`]).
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
  /// The connections passed on to the loopback servers, with the real peer and protocol of each.
  readonly #hop = new Hop();
  /// Connections still sending their ClientHello.
  readonly #pending = new Set<net.Socket>();
  readonly #helloWaiters: Array<() => void> = [];
  /// The decrypted HTTP/2 connections: each sends a GOAWAY of the listener's own, and resolves once closed.
  readonly #h2 = new Set<{ goaway(): void; closed: Promise<void> }>();
  readonly #front: net.Server;
  readonly #unsubscribe: Unsubscribe;

  private constructor(
    addr: SocketAddr,
    private readonly app: App,
    private readonly tls: Tls,
    private readonly upgradeHeaders: UpgradeHeaders | undefined,
    front?: net.Server,
  ) {
    this.#addr = addr;
    this.ended = new Promise((resolve) => {
      this.#end = resolve;
    });
    // The pinned certificate's server starts at once, so a certificate Bun cannot load fails the bind.
    this.#serverFor(tls.resolver.sniTable().fallback);
    this.#front = front ?? net.createServer();
    this.#front.removeAllListeners("connection");
    this.#front.on("connection", (socket: net.Socket) => this.#accept(socket));
    this.#unsubscribe = tls.resolver.onChange(() => this.#prune());
  }

  get addr(): SocketAddr {
    return this.#addr;
  }

  static async bind(
    addr: SocketAddr,
    app: App,
    tls: Tls,
    upgradeHeaders?: UpgradeHeaders,
    how: { fd?: number | undefined } = {},
  ): Promise<TlsListener> {
    const pre = how.fd === undefined ? early.get(addr.toString()) : undefined;
    if (pre !== undefined) {
      // Bound at start-up: take it over and serve the connections that waited.
      early.delete(addr.toString());
      const listener = new TlsListener(addr, app, tls, upgradeHeaders, pre.server);
      pre.server.removeAllListeners("error");
      pre.server.on("error", (error) => log.warn("a listener failed", { error: errorText(error) }));
      const waited = pre.waiting.splice(0).filter((socket) => !socket.destroyed);
      for (const socket of waited) {
        socket.removeAllListeners("error");
        listener.#accept(socket);
      }
      log.info("serving on the port bound at start-up", { addr: addr.toString(), inherited: pre.inherited, waited: waited.length });
      return listener;
    }
    const listener = new TlsListener(addr, app, tls, upgradeHeaders);
    try {
      await listenFront(listener.#front, addr, how.fd);
    } catch (error) {
      listener.#unsubscribe();
      for (const server of listener.#allServers()) void server.stop(true).catch(() => undefined);
      throw error;
    }
    const bound = listener.#front.address();
    listener.#front.on("error", (error) => log.warn("a listener failed", { error: errorText(error) }));
    if (bound !== null && typeof bound === "object") listener.#addr = SocketAddr.of(addr.ip, bound.port);
    if (how.fd !== undefined) log.info("serving on the socket systemd kept", { addr: addr.toString(), fd: how.fd });
    else storeBound(listener.#addr);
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
    this.#finish(deadline, sockets);
  }

  #stopAccepting(): void {
    this.#closing = true;
    this.#unsubscribe();
    // When the server drains, systemd keeps the socket, and connections wait in it for the next process.
    // When the port goes away while the server keeps running, it leaves the store first, so the port closes.
    // That happens when a service host or the domain is removed.
    if (!ending) void unstore(this.#addr);
    this.#front.close();
  }

  /// Serves the connections accepted before the front closed, so none is dropped.
  /// Some may still be sending their ClientHello, and those are passed on first.
  /// Each HTTP/1.1 connection then gets to send its first request before the servers stop,
  /// since Bun's `stop(false)` closes a connection with nothing in flight.
  /// HTTP/2 clients hear of the shutdown first ([`#goawayFirst`]).
  async #passOnAccepted(deadline: number): Promise<void> {
    // A ClientHello comes right after the connection opens. One silent connection must not hold the drain.
    await within(this.#hellosDone(), Math.min(FIRST_REQUEST_GRACE_MS, deadline - Date.now()));
    for (const socket of this.#pending) socket.destroy();
    this.#pending.clear();
    this.#hop.stopped = true;
    await within(this.#hellosDone(), Math.min(FIRST_REQUEST_GRACE_MS, deadline - Date.now()));
    const h2Closed = this.#goawayFirst();
    await Promise.all([
      within(this.#hop.firstRequests(), Math.min(FIRST_REQUEST_GRACE_MS, deadline - Date.now())),
      within(h2Closed, Math.min(H2_GOAWAY_WAIT_MS, deadline - Date.now())),
    ]);
  }

  /// Tells every HTTP/2 client to open no more streams (RFC 9113 §6.8, graceful shutdown).
  /// The GOAWAY names the highest stream id, so streams already on their way are still served.
  /// Bun's own GOAWAY on `stop(false)` names the last stream it took, and a client fails every stream it sent after that one
  /// but before the GOAWAY reached it.
  /// Resolves once every HTTP/2 client has closed its connection, as clients do when their streams end.
  #goawayFirst(): Promise<void> {
    const closed = Array.from(this.#h2, (connection) => {
      connection.goaway();
      return connection.closed;
    });
    return Promise.all(closed).then(() => undefined);
  }

  /// Closes the WebSockets once `sockets` resolves, when given (the server's drain).
  /// Then the servers stop and the passed-on connections deliver what is left, all by `deadline`.
  #finish(deadline: number, sockets?: Promise<void>): void {
    void (async () => {
      try {
        await this.#passOnAccepted(deadline);
        await this.#hop.finish(() => this.#allServers(), this.#long, deadline, sockets);
      } catch (error) {
        log.warn("a listener failed", { error: errorText(error) });
      } finally {
        this.#forceClose();
        this.#end();
      }
    })();
  }

  /// Resolves once no accepted connection is still sending its ClientHello or connecting to its loopback server.
  async #hellosDone(): Promise<void> {
    if (this.#pending.size > 0) {
      await new Promise<void>((resolve) => {
        this.#helloWaiters.push(resolve);
      });
    }
    await this.#hop.connected();
  }

  #allServers(): Server<unknown>[] {
    return [...[...this.#servers.values()].flatMap((loopback) => [loopback.h1, loopback.h2]), ...this.#draining];
  }

  #forceClose(): void {
    for (const server of this.#allServers()) void server.stop(true).catch(() => undefined);
    this.#hop.destroyAll();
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
    const hop = this.#hop;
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
      fetch: hop.fetch(app, upgradeHeaders, long),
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
          const passed = hop.passed(self, request, HTTP_2);
          // Bun names a cleartext request `http:`, but the client spoke TLS to the listener.
          const secure = new Request(`https:${request.url.slice(request.url.indexOf(":") + 1)}`, request);
          const resolve = (r: Request): Peer | undefined => hop.passed(self, r === secure ? request : r, HTTP_2)?.peer;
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
    if (this.#hop.stopped) {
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
      if (this.#pending.size === 0) for (const wake of this.#helloWaiters.splice(0)) wake();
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
    else this.#hop.pass(socket, first, { peer, httpVersion: HTTP_1_1 }, loopback.h1);
  }

  /// Decrypts the HTTP/2 connection `socket`, whose first bytes were `first`, with the certificate of `loopback`.
  /// Its cleartext goes to the loopback HTTP/2 server, each header block through a [`FieldTrimmer`].
  /// Bun's own TLS would hand the stream to its HTTP/2 code, which resets a request with a padded header value.
  // KEEP(H2: Bun 1.4.3 resets HTTP/2 streams whose header values start or end with a space or tab, and hyper did not;
  // evidence server/src/server/http2.test.ts)
  #decrypt(socket: net.Socket, first: Buffer, entry: Passed, loopback: Loopback): void {
    if (this.#hop.stopped || socket.destroyed) {
      socket.destroy();
      return;
    }
    socket.unshift(first);
    const clear = new TLSSocket(socket, { isServer: true, secureContext: loopback.context, ALPNProtocols: ["h2"] });
    const upstream = this.#hop.connect(socket, loopback.h2.port ?? 0, entry, false);
    const close = (): void => {
      clear.destroy();
      socket.destroy();
      upstream.destroy();
    };
    for (const stream of [socket, clear, upstream]) stream.on("error", close);
    const frames = new ServerFrames();
    const send = (parts: Uint8Array[]): boolean => {
      let room = true;
      for (const part of parts) if (!clear.writableEnded) room = clear.write(part) && room;
      return room;
    };
    const { promise: closed, resolve: wasClosed } = Promise.withResolvers<void>();
    const h2 = { goaway: () => void send(frames.insert(goawayFrame(MAX_STREAM_ID))), closed };
    this.#h2.add(h2);
    socket.once("close", () => {
      this.#h2.delete(h2);
      wasClosed();
      clear.destroy();
    });
    clear.once("close", () => socket.destroy());
    upstream.once("close", () => {
      // Nothing more comes from the server: deliver what is buffered, then close.
      if (clear.writableFinished) {
        socket.destroy();
      } else {
        clear.once("finish", () => socket.destroy());
        if (!clear.writableEnded) clear.end();
      }
    });
    upstream.once("connect", () => {
      const fields = new FieldTrimmer();
      clear.on("data", (chunk: Buffer) => {
        let room = true;
        for (const part of fields.push(chunk)) room = upstream.write(part) && room;
        if (!room) clear.pause();
      });
      upstream.on("drain", () => clear.resume());
      clear.once("end", () => upstream.end());
      upstream.on("data", (chunk: Buffer) => {
        if (!send(frames.push(chunk))) upstream.pause();
      });
      clear.on("drain", () => upstream.resume());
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
