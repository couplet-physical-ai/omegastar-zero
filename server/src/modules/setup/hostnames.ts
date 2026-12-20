//! Service hosts: services that need a host of their own instead of a path under the server's.
//! With a domain, a service with prefix `chat` is served at `chat.<domain>` with its own certificate;
//! without one, at its dedicated port with the pinned certificate.
//! The daemon reverse-proxies either to the service's plain-HTTP upstream.
//! The registry lives in the `server.hostnames` setting.

import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

import type { ServerWebSocket } from "bun";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { WSContext, WSEvents, WSMessageReceive } from "hono/ws";
import { z } from "zod";

import {
  type AppState,
  bodyOf,
  compareUtf8,
  debugStr,
  dial,
  Exchange,
  ExchangeError,
  type IpAddr,
  logger,
  type OmzEnv,
  OmzError,
  openUpstream,
  type OutBody,
  pause,
  type PingEvents,
  rawPairs,
  receiverCloseCode,
  RETRY_WAIT_MS,
  sendAgain,
  serde,
  setLength,
  settings,
  SocketAddr,
  string,
  u16,
  Watch,
  WebSocket,
} from "../../core/index.ts";
import { readLock } from "../identity/lock.ts";
import { SetupError } from "./error.ts";
import { guardAnswer, serviceGate } from "./service-lock.ts";
import { running } from "./index.ts";
import type { Setup } from "./machine.ts";
import type { CertStatus } from "./tls.ts";

const log = logger("omz_setup::hostnames");

/// Settings key of the registry.
export const SETTING = "server.hostnames";
/// Dedicated ports handed out to services that name none, `7446..=7499`.
/// 7444 stays free for chat, and 7445 is the push bouncer.
export const PORTS = { start: 7446, end: 7499 } as const;
/// Whether `port` is in [`PORTS`].
export function inPorts(port: number): boolean {
  return port >= PORTS.start && port <= PORTS.end;
}
/// Ports a service may not take: HTTPS, the server's default port, chat, the push bouncer and the default
/// internal listener. The server's own listen and internal ports are taken as well.
const RESERVED_PORTS = [443, 7443, 7444, 7445, 7480] as const;
/// Prefixes that name the server itself in common setups.
const RESERVED_PREFIXES = ["www", "api"] as const;
/// Serializes registry changes across requests and processes (`0x6f6d_7a68_6f73_7473` as an i64).
const LOCK_KEY = 0x6f6d_7a68_6f73_7473n;
/// The response header that tells clients the server's address once its domain's certificate is active.
export const PUBLIC_URL_HEADER = "x-omz-public-url";
const CONNECT_TIMEOUT_MS = 5_000;
/// How long a service has to start its answer, long enough for long-polling services (`responseMs`).
/// It counts from when the request, body included, has gone to the service, so a slow upload is never cut.
/// A body that stops moving is cut instead: no byte for `bodyIdleMs` while it is sent ends the request.
/// That is v0.2.5's bound for a body that stalls at once. Tests shorten both.
export const limits = { responseMs: 300_000, bodyIdleMs: 300_000 };
/// The longest delay `setTimeout` takes, about 24.8 days, for core's `Exchange`.
/// Its own clock starts with the request, so `AnswerClock` keeps the time instead.
const NO_CLOCK_MS = 2 ** 31 - 1;
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
] as const;

/// A service asking for a host of its own (`#[serde(deny_unknown_fields)]`).
export interface Hostname {
  /// The service's id, e.g. `erp`; one entry per service.
  service: string;
  /// One DNS label: the service is served at `<prefix>.<domain>`.
  prefix: string;
  /// Where the service listens for plain HTTP: `host:port`, an address, a DNS name or a K3s Service name.
  upstream: string;
  /// Dedicated port when the server has no domain; one from 7446-7499 when absent.
  port?: number | null | undefined;
}

/// The serde shape of [`Hostname`]: unknown fields are refused, `port` is `Option<u16>`.
export const HostnameSchema = serde(
  z
    .object({
      service: string(),
      prefix: string(),
      upstream: string(),
      port: u16().nullish(),
    })
    .strict(),
  { name: "Hostname" },
);

/// A registered service host.
export interface Entry {
  service: string;
  prefix: string;
  upstream: string;
  port: number;
}

/// The serde shape of [`Entry`], as the setting stores it (unknown fields ignored, `port` is `u16`).
export const EntrySchema = serde(
  z.object({
    service: string(),
    prefix: string(),
    upstream: string(),
    port: u16(),
  }),
  { name: "Entry" },
);

/// The certificate state of a service host.
export interface HostCert {
  status: CertStatus;
  not_after: string | null;
}

/// A service host as the API shows it.
export interface HostnameView {
  service: string;
  prefix: string;
  upstream: string;
  port: number;
  /// `<prefix>.<domain>`, or null without a domain.
  host: string | null;
  /// Where people open the service.
  url: string;
  /// Null without a domain: the dedicated port serves the pinned certificate.
  certificate: HostCert | null;
}

function entryOf(value: { service: string; prefix: string; upstream: string; port: number }): Entry {
  return { service: value.service, prefix: value.prefix, upstream: value.upstream, port: value.port };
}

function sameEntries(a: readonly Entry[], b: readonly Entry[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        entry.service === other.service &&
        entry.prefix === other.prefix &&
        entry.upstream === other.upstream &&
        entry.port === other.port
      );
    })
  );
}

/// The live copy of the registry that routing reads.
export class Registry {
  readonly #entries = new Watch<Entry[]>([]);

  static default(): Registry {
    return new Registry();
  }

  entries(): Entry[] {
    return this.#entries.get().map(entryOf);
  }

  /// The same as [`entries`]: the current registry.
  get(): Entry[] {
    return this.entries();
  }

  /// Changes of the registry, for the listeners on the dedicated ports: `listener` runs on every change only.
  subscribe(listener: (entries: Entry[]) => void): () => void {
    return this.#entries.subscribe((entries) => {
      listener(entries.map(entryOf));
    });
  }

  /// The underlying watch, for callers that want `changed()`.
  watch(): Watch<Entry[]> {
    return this.#entries;
  }

  /// Replaces the registry; subscribers hear of it only when it changed (`send_if_modified`).
  replace(entries: Entry[]): void {
    if (sameEntries(this.#entries.get(), entries)) return;
    this.#entries.send(entries.map(entryOf));
  }
}

function invalid(field: string, message: string): SetupError {
  return new SetupError({ kind: "Field", code: "invalid_hostname", field, message });
}

/// Rust's `str::len` is in UTF-8 bytes.
function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function isLabel(text: string): boolean {
  const length = byteLength(text);
  return length >= 1 && length <= 63 && !text.startsWith("-") && !text.endsWith("-") && /^[a-z0-9-]*$/.test(text);
}

/// `u16::from_str`: an optional `+`, then ASCII digits, at most 65535.
function parseU16(text: string): number | undefined {
  if (!/^\+?[0-9]+$/.test(text)) return undefined;
  const value = Number(text.startsWith("+") ? text.slice(1) : text);
  return value <= 0xffff ? value : undefined;
}

/// The `url::ParseError` text `Url::parse("http://{text}/")` fails with, for a text the WHATWG parser refused.
function urlError(text: string): string {
  const rest = `${text}/`;
  const end = rest.search(/[/?#\\]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const at = authority.lastIndexOf("@");
  const hostPort = at === -1 ? authority : authority.slice(at + 1);
  let host: string;
  let port: string | undefined;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    host = close === -1 ? hostPort : hostPort.slice(0, close + 1);
    const after = close === -1 ? "" : hostPort.slice(close + 1);
    port = after.startsWith(":") ? after.slice(1) : undefined;
  } else {
    const colon = hostPort.indexOf(":");
    host = colon === -1 ? hostPort : hostPort.slice(0, colon);
    port = colon === -1 ? undefined : hostPort.slice(colon + 1);
  }
  if (host === "") return "empty host";
  if (host.startsWith("[")) return "invalid IPv6 address";
  const labels = host.replace(/\.$/, "").split(".");
  const last = labels[labels.length - 1] ?? "";
  if (/^[0-9]+$/.test(last) || /^0[xX][0-9a-fA-F]*$/.test(last)) return "invalid IPv4 address";
  if (/[\0\t\n\r #%/:<>?@[\\\]^|]/.test(host) || /[^\x21-\x7e]/.test(host)) {
    return "invalid international domain name";
  }
  if (port !== undefined && (!/^[0-9]*$/.test(port) || Number(port) > 0xffff)) return "invalid port number";
  return "invalid international domain name";
}

/// `host:port` with a port, nothing else: what the proxy connects to.
export function validUpstream(text: string): string {
  const bad = (): SetupError => invalid("upstream", `upstream ${text} is not host:port`);
  const colon = text.lastIndexOf(":");
  const port = colon === -1 ? undefined : parseU16(text.slice(colon + 1));
  if (port === undefined) throw bad();
  let url: URL;
  try {
    url = new URL(`http://${text}/`);
  } catch {
    throw invalid("upstream", `upstream ${text} is not host:port: ${urlError(text)}`);
  }
  const plain =
    url.username === "" && url.password === "" && url.pathname === "/" && url.search === "" && url.hash === "";
  const host = url.hostname;
  if (plain && host !== "") return `${host}:${port}`;
  throw bad();
}

/// Checks `hostname` and places it among `others` (every other service), keeping its old port when it had one.
/// `own` are the server's own ports: where it listens, and its internal listener.
export function place(
  hostname: Hostname,
  old: Entry | undefined,
  others: readonly Entry[],
  own: readonly [number, number],
): Entry {
  const service = hostname.service.trim();
  if (!isLabel(service)) {
    throw invalid("service", `service ${service} is not a lowercase id of letters, digits and dashes`);
  }
  const prefix = hostname.prefix.trim().toLowerCase();
  if (!isLabel(prefix) || (RESERVED_PREFIXES as readonly string[]).includes(prefix)) {
    throw invalid("prefix", `prefix ${prefix} is not one DNS label, or is reserved (www, api)`);
  }
  const upstream = validUpstream(hostname.upstream.trim());
  const other = others.find((entry) => entry.prefix === prefix);
  if (other !== undefined) {
    throw taken(`prefix ${prefix} is taken by ${other.service}`);
  }
  const free = (port: number): boolean =>
    !own.includes(port) &&
    !(RESERVED_PORTS as readonly number[]).includes(port) &&
    others.every((entry) => entry.port !== port);
  const wanted = hostname.port ?? old?.port;
  let port: number;
  if (wanted !== undefined && wanted !== null) {
    if (wanted < 1024) throw invalid("port", `port ${wanted} is below 1024`);
    if (!free(wanted)) throw taken(`port ${wanted} is in use`);
    port = wanted;
  } else {
    let found: number | undefined;
    for (let candidate = PORTS.start; candidate <= PORTS.end; candidate += 1) {
      if (free(candidate)) {
        found = candidate;
        break;
      }
    }
    if (found === undefined) throw taken("every port from 7446 to 7499 is in use");
    port = found;
  }
  return { service, prefix, upstream, port };
}

function taken(message: string): SetupError {
  return new SetupError({
    kind: "Core",
    source: OmzError.domain(
      409,
      "hostname_taken",
      message,
      "Pick another prefix or port, or remove the other service's host first.",
    ),
  });
}

function sortEntries(entries: Entry[]): void {
  entries.sort((a, b) => compareUtf8(a.service, b.service));
}

/// `Vec<Entry>`, the type of the setting: `settings::get::<Vec<Entry>>` reads it with `serde_json::from_value`.
export const EntriesSchema = z.array(EntrySchema);

/// The registry from the database, sorted by service. Throws `OmzError`.
export async function list(state: AppState): Promise<Entry[]> {
  const entries = (await settings.get(state.db().sql, SETTING, EntriesSchema)) ?? [];
  sortEntries(entries);
  return entries;
}

/// Adds or changes the host of `hostname.service`, then routes and certificates follow.
/// Returns the entry and the whole registry.
export async function put(state: AppState, hostname: Hostname): Promise<[Entry, Entry[]]> {
  try {
    const own: [number, number] = [state.config().listen.port, state.config().services.internalPort];
    return await state.db().sql.begin(async (tx) => {
      await tx.unsafe("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY.toString()]);
      const entries = (await settings.get(tx, SETTING, EntriesSchema)) ?? [];
      const service = hostname.service.trim();
      const old = entries.findIndex((entry) => entry.service === service);
      const oldEntry = old === -1 ? undefined : entries.splice(old, 1)[0];
      const entry = place(hostname, oldEntry, entries, own);
      entries.push(entryOf(entry));
      sortEntries(entries);
      await settings.set(tx, SETTING, entries);
      return [entry, entries] as [Entry, Entry[]];
    });
  } catch (error) {
    throw SetupError.from(error);
  }
}

/// Removes the host of `service`; true when there was one. Returns the remaining registry.
export async function del(state: AppState, service: string): Promise<[boolean, Entry[]]> {
  try {
    return await state.db().sql.begin(async (tx) => {
      await tx.unsafe("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY.toString()]);
      const all = (await settings.get(tx, SETTING, EntriesSchema)) ?? [];
      const entries = all.filter((entry) => entry.service !== service);
      const removed = entries.length !== all.length;
      if (removed) {
        await settings.set(tx, SETTING, entries);
      }
      return [removed, entries] as [boolean, Entry[]];
    });
  } catch (error) {
    throw SetupError.from(error);
  }
}

/// Rust's `delete` (a reserved word as a plain function name in some positions; both names work).
export { del as delete };

/// Registers a service host from code (bundled services, add-ons); the same as
/// `PUT /api/v1/server/hostnames/{service}`.
export async function register(state: AppState, hostname: Hostname): Promise<Entry> {
  const [entry, entries] = await put(state, hostname);
  running()?.setHostnames(entries);
  return entry;
}

/// Removes the host of `service`; true when there was one.
export async function unregister(state: AppState, service: string): Promise<boolean> {
  const [removed, entries] = await del(state, service);
  running()?.setHostnames(entries);
  return removed;
}

/// How `entry` is reached with `domain`, or at `address` without one.
export function view(
  entry: Entry,
  domain: string | undefined,
  address: IpAddr,
  cert: (name: string) => HostCert,
): HostnameView {
  const host = domain === undefined ? null : `${entry.prefix}.${domain}`;
  const url = host === null ? `https://${SocketAddr.of(address, entry.port).toString()}` : `https://${host}`;
  return {
    service: entry.service,
    prefix: entry.prefix,
    upstream: entry.upstream,
    port: entry.port,
    host,
    url,
    certificate: host === null ? null : cert(host),
  };
}

/// The registered entry that `host` (a Host header, maybe with a port) names under `domain`.
export function matching(host: string, domain: string, entries: readonly Entry[]): Entry | undefined {
  const colon = host.lastIndexOf(":");
  const bare = colon !== -1 && /^[0-9]*$/.test(host.slice(colon + 1)) ? host.slice(0, colon) : host;
  const name = bare.replace(/\.+$/, "").toLowerCase();
  if (!name.endsWith(domain)) return undefined;
  const head = name.slice(0, name.length - domain.length);
  if (!head.endsWith(".")) return undefined;
  const prefix = head.slice(0, -1);
  return entries.find((entry) => entry.prefix === prefix);
}

/// The Host header. An HTTP/1 request carries no authority in its target, so there is nothing else to read.
export function requestHost(request: Request): string | undefined {
  return request.headers.get("host") ?? undefined;
}

/// `HeaderValue::from_str`: visible ASCII, space, tab and any non-ASCII UTF-8 byte.
function validHeaderValue(text: string): boolean {
  for (const byte of Buffer.from(text, "utf8")) {
    if (!((byte >= 32 && byte !== 127) || byte === 9)) return false;
  }
  return true;
}

/// Whether an answer with `status` may carry the server's address.
/// Under the Google-only lock, only a 2xx answer carries it.
/// So a refusal names nothing before Google sign-in.
export function publicUrlAllowed(locked: boolean, status: number): boolean {
  return !locked || (status >= 200 && status < 300);
}

/// The outermost layer of the server: requests for a service host go to its upstream; every other
/// response says the server's address once the domain's certificate is active.
/// Under the Google-only lock, only a 2xx response says it.
export function front(setup: Setup): MiddlewareHandler<OmzEnv> {
  return async (c, next) => {
    const domain = setup.currentDomain();
    if (domain !== undefined) {
      const host = requestHost(c.req.raw);
      if (host !== undefined) {
        const entry = matching(host, domain, setup.hostnames().entries());
        if (entry !== undefined) {
          const gate = await serviceGate(setup.app(), c.req.raw, `https://${host}${pathAndQuery(c.req.url)}`);
          if (gate.kind === "Answer") return gate.response;
          const path = new URL(c.req.url).pathname;
          return await guardAnswer(gate, path, await proxy(entry, host, c, gate.strip ? { value: gate.cookie } : undefined));
        }
      }
    }
    await next();
    if (domain !== undefined && setup.tls().resolver().nameCert(domain).status === "active") {
      const value = `https://${domain}`;
      const locked = (await readLock(setup.app())).enabled;
      if (validHeaderValue(value) && publicUrlAllowed(locked, c.res.status)) {
        try {
          c.res.headers.set(PUBLIC_URL_HEADER, value);
        } catch {
          c.res = new Response(c.res.body, c.res);
          c.res.headers.set(PUBLIC_URL_HEADER, value);
        }
      }
    }
    return undefined;
  };
}

/// The `Cookie` header the service gets instead of the client's: `value` undefined sends none.
interface Cookie {
  value: string | undefined;
}

/// The path and query the client asked for, as sent.
function pathAndQuery(raw: string): string {
  const url = new URL(raw);
  return `${url.pathname}${url.search}`;
}

/// What the dedicated port of `service` serves: every request goes to the service's upstream.
export function portApp(setup: Setup, service: string): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.all("*", async (c) => {
    const entry = setup
      .hostnames()
      .entries()
      .find((one) => one.service === service);
    if (entry === undefined) {
      return OmzError.notFound("service host").toResponse();
    }
    const host = requestHost(c.req.raw) ?? `${setup.address()}:${entry.port}`;
    const gate = await serviceGate(setup.app(), c.req.raw, `https://${host}${pathAndQuery(c.req.url)}`);
    if (gate.kind === "Answer") return gate.response;
    const path = new URL(c.req.url).pathname;
    return await guardAnswer(gate, path, await proxy(entry, host, c, gate.strip ? { value: gate.cookie } : undefined));
  });
  return app;
}

/// Header names to their values, in insertion order (an `http::HeaderMap`).
export type HeaderList = Map<string, string[]>;

function isUpgrade(headers: Headers): boolean {
  const value = headers.get("connection");
  return value !== null && value.split(",").some((token) => token.trim().toLowerCase() === "upgrade");
}

/// The headers the upstream gets: the client's, without hop-by-hop and forwarding ones, with the original
/// host and `X-Forwarded-Proto/Host/For`.
export function upstreamHeaders(incoming: Headers, host: string, client: IpAddr | undefined): HeaderList {
  const upgrade = isUpgrade(incoming);
  const headers: HeaderList = new Map();
  const append = (name: string, value: string): void => {
    const values = headers.get(name);
    if (values === undefined) headers.set(name, [value]);
    else values.push(value);
  };
  const names = new Set<string>();
  incoming.forEach((_value, name) => {
    names.add(name.toLowerCase());
  });
  for (const name of names) {
    const hop = (HOP_BY_HOP as readonly string[]).includes(name) && !(upgrade && name === "upgrade");
    if (hop || name.startsWith("x-forwarded-") || name === "host") continue;
    const values = name === "set-cookie" ? incoming.getSetCookie() : [incoming.get(name) ?? ""];
    for (const value of values) append(name, value);
  }
  if (upgrade) {
    headers.set("connection", ["upgrade"]);
  }
  if (!validHeaderValue(host)) {
    throw new ProxyError({ kind: "Header" });
  }
  headers.set("host", [host]);
  headers.set("x-forwarded-proto", ["https"]);
  headers.set("x-forwarded-host", [host]);
  if (client !== undefined && validHeaderValue(client)) {
    headers.set("x-forwarded-for", [client]);
  }
  return headers;
}

export type ProxyErrorVariant =
  | { kind: "Header" }
  | { kind: "Request"; source?: unknown }
  | { kind: "Connect"; upstream: string; source: unknown }
  | { kind: "Timeout" }
  | { kind: "Http"; source: unknown };

function proxyMessage(variant: ProxyErrorVariant): string {
  switch (variant.kind) {
    case "Header":
      return "the Host header cannot be forwarded";
    case "Request":
      return "cannot build the request to the service";
    case "Connect":
      return `cannot connect to the service at ${variant.upstream}`;
    case "Timeout":
      return "the service did not answer in time";
    case "Http":
      return "HTTP exchange with the service failed";
  }
}

export class ProxyError extends Error {
  readonly variant: ProxyErrorVariant;

  constructor(variant: ProxyErrorVariant) {
    super(proxyMessage(variant));
    this.name = "ProxyError";
    this.variant = variant;
  }

  get kind(): ProxyErrorVariant["kind"] {
    return this.variant.kind;
  }

  /// The error and its source, for the log (Rust's `{:?}`).
  debug(): string {
    const variant = this.variant;
    if (variant.kind === "Connect") {
      return `Connect { upstream: ${debugStr(variant.upstream)}, source: ${debugStr(errorText(variant.source))} }`;
    }
    if (variant.kind === "Header") return "Header(InvalidHeaderValue { _priv: () })";
    if (variant.kind === "Http" || variant.kind === "Request") {
      const source = variant.source instanceof Error ? variant.source.message : String(variant.source);
      return `${variant.kind}(${source})`;
    }
    return "Timeout(Elapsed(()))";
  }

  /// When the caller already went away (`gone`), axum had dropped the handler: nothing is logged.
  toResponse(gone?: AbortSignal): Response {
    if (gone?.aborted !== true) log.warn("service host proxy failed", { error: this.debug() });
    const [status, code, hint] =
      this.variant.kind === "Header" || this.variant.kind === "Request"
        ? [400, "bad_service_request", "Check the request path and headers."]
        : [
            502,
            "service_unreachable",
            "Check that the service runs and listens at the upstream in GET /api/v1/server/hostnames.",
          ];
    return OmzError.domain(status, code, this.message, hint).toResponse();
  }
}

/// Sends the request to `entry`'s upstream as HTTP/1.1, bridging websocket upgrades.
export async function proxy(entry: Entry, host: string, c: Context<OmzEnv>, cookie?: Cookie): Promise<Response> {
  try {
    return await send(entry.upstream, host, c, cookie);
  } catch (error) {
    if (error instanceof ProxyError) return error.toResponse(c.req.raw.signal);
    return new ProxyError({ kind: "Http", source: error }).toResponse(c.req.raw.signal);
  }
}

/// The Bun server behind a Hono context, as `hono/bun` finds it.
interface BunServerLike {
  upgrade(request: Request, options: { headers?: Headers; data?: unknown }): boolean;
  requestIP?(request: Request): { address: string } | null;
}

function bunServer(c: Context<OmzEnv>): BunServerLike | undefined {
  const env = c.env as unknown;
  if (typeof env !== "object" || env === null) return undefined;
  const server = "server" in env ? (env as { server: unknown }).server : env;
  return typeof server === "object" && server !== null && "upgrade" in server
    ? (server as BunServerLike)
    : undefined;
}

function clientAddress(c: Context<OmzEnv>): IpAddr | undefined {
  const peer = c.get("peer");
  if (peer !== undefined) return peer.address;
  try {
    return bunServer(c)?.requestIP?.(c.req.raw)?.address;
  } catch {
    return undefined;
  }
}

/// `host:port` split for `dial`, with the brackets of an IPv6 address removed.
function hostAndPort(upstream: string): [string, number] {
  const colon = upstream.lastIndexOf(":");
  const name = upstream.slice(0, colon);
  const host = name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
  return [host, Number(upstream.slice(colon + 1))];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/// What failed with the service, as the proxy's own error. Its kind picks the status in `toResponse`.
function proxyError(error: unknown, upstream: string): ProxyError {
  if (error instanceof ProxyError) return error;
  if (!(error instanceof ExchangeError)) return new ProxyError({ kind: "Http", source: error });
  switch (error.kind) {
    case "connect":
      return new ProxyError({ kind: "Connect", upstream, source: error.cause });
    case "timeout":
      return new ProxyError({ kind: "Timeout" });
    case "request":
      return new ProxyError({ kind: "Request", source: error.cause });
    case "http":
    case "gone":
      return new ProxyError({ kind: "Http", source: error.cause });
  }
}

/// A WebSocket handshake the server can take over.
/// Any other upgrade goes to the service as a plain request, and a `101` to it cannot reach the client.
function isWebSocket(headers: Headers): boolean {
  return headers.get("upgrade")?.trim().toLowerCase() === "websocket" && headers.has("sec-websocket-key");
}

/// One HTTP/1.1 exchange on a connection of its own, through node:http in core's proxykit.
/// WebSocket handshakes go through core's `ws` client.
async function send(upstream: string, host: string, c: Context<OmzEnv>, cookie: Cookie | undefined): Promise<Response> {
  const request = c.req.raw;
  const headers = upstreamHeaders(request.headers, host, clientAddress(c));
  if (cookie !== undefined) {
    // The Google-only lock's cookie is the site's, not the service's.
    if (cookie.value === undefined) headers.delete("cookie");
    else headers.set("cookie", [cookie.value]);
  }
  const downstream = isUpgrade(request.headers);
  if (downstream) {
    // Frames are relayed message by message, so no extension (compression) is negotiated with the service.
    headers.delete("sec-websocket-extensions");
  }
  // A chunked body is re-chunked; a length sent next to it goes.
  const chunked = request.headers.has("transfer-encoding");
  if (chunked) headers.delete("content-length");
  const pairs = [...headers].flatMap(([name, values]) => values.map((value): [string, string] => [name, value]));
  const url = new URL(request.url);
  const target = `${url.pathname}${url.search}` || "/";
  const [name, port] = hostAndPort(upstream);
  try {
    const socket = await dial([name], port, CONNECT_TIMEOUT_MS, request.signal);
    const server = bunServer(c);
    if (downstream && server !== undefined && isWebSocket(request.headers)) {
      return await bridge(server, request, socket, upstream, target, pairs);
    }
    // Only a body the client framed is sent. GET, HEAD and CONNECT drop a chunked one.
    const framed = chunked || Number(request.headers.get("content-length") ?? "0") > 0;
    const sent = setLength(
      request.method,
      pairs,
      framed && request.body !== null ? { kind: "stream", stream: request.body } : { kind: "none" },
    );
    for (let attempt = 1; ; attempt += 1) {
      const clock = new AnswerClock(limits.responseMs, limits.bodyIdleMs, request.signal);
      const body: OutBody = sent.kind === "stream" ? { kind: "stream", stream: clock.whenRead(sent.stream) } : sent;
      if (body.kind !== "stream") clock.start();
      const exchange = new Exchange({
        socket: attempt === 1 ? socket : await dial([name], port, CONNECT_TIMEOUT_MS, request.signal),
        method: request.method,
        target,
        headers: pairs,
        body,
        responseMs: NO_CLOCK_MS,
        signal: clock.signal,
      });
      let answer: Awaited<Exchange["answer"]>;
      try {
        answer = await exchange.answer;
      } catch (error) {
        // A pod being replaced can drop a connection it took: the request goes once more where that is safe.
        const again = attempt === 1 && !clock.elapsed() && sendAgain(error, request.method, sent);
        if (again && (await pause(RETRY_WAIT_MS, request.signal))) continue;
        throw clock.elapsed() ? new ProxyError({ kind: "Timeout" }) : error;
      } finally {
        clock.stop();
      }
      if (answer.kind === "upgrade") {
        exchange.abort();
        throw new ProxyError({ kind: "Http", source: new Error("the client cannot take the upgrade") });
      }
      return relay(answer.response, request.method, () => {
        exchange.abort();
      });
    }
  } catch (error) {
    throw proxyError(error, upstream);
  }
}

/// The time a service has to start its answer, from when the request's body has all been read and handed to it.
/// While the body is sent, each byte that moves restarts an idle clock, so a body that stops is cut.
/// `signal` aborts when the client goes away or either time runs out.
class AnswerClock {
  readonly signal: AbortSignal;
  readonly #ms: number;
  readonly #idleMs: number;
  readonly #out = new AbortController();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #stopped = false;

  constructor(ms: number, idleMs: number, client: AbortSignal) {
    this.#ms = ms;
    this.#idleMs = idleMs;
    this.signal = AbortSignal.any([client, this.#out.signal]);
  }

  /// The body moved: its idle time starts over.
  #moved(): void {
    clearTimeout(this.#idle);
    if (this.#stopped) return;
    this.#idle = setTimeout(() => this.#out.abort(), this.#idleMs);
  }

  /// Starts the time, once; never after `stop`.
  start(): void {
    clearTimeout(this.#idle);
    if (this.#stopped || this.#timer !== undefined) return;
    this.#timer = setTimeout(() => this.#out.abort(), this.#ms);
  }

  /// The answer came, or the exchange failed: the time stops for good.
  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    clearTimeout(this.#idle);
  }

  elapsed(): boolean {
    return this.#out.signal.aborted;
  }

  /// `body` as it is, with the idle time running while it is read and the answer time once its last byte is.
  whenRead(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    this.#moved();
    return body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          this.#moved();
          controller.enqueue(chunk);
        },
        flush: () => this.start(),
      }),
    );
  }
}

/// The service's answer as the client's response, with status, reason and headers as they came.
/// The body streams with backpressure, and HEAD, 204 and 304 answers have none.
/// `abort` drops the service's connection.
function relay(answer: IncomingMessage, method: string, abort: () => void): Response {
  const status = answer.statusCode ?? 0;
  const headers = new Headers();
  for (const [name, value] of rawPairs(answer.rawHeaders)) {
    try {
      headers.append(name, value);
    } catch {
      // A value fetch's Headers refuses cannot be sent on.
    }
  }
  const empty = method === "HEAD" || status === 204 || status === 304;
  if (empty) abort();
  try {
    return new Response(empty ? null : bodyOf(answer, abort), {
      status,
      statusText: answer.statusMessage ?? "",
      headers,
    });
  } catch (error) {
    abort();
    throw new ProxyError({ kind: "Http", source: error });
  }
}

/// The server's own socket under Hono's `WSContext`, for the control frames Hono does not send.
function serverSocket(client: WSContext): ServerWebSocket<unknown> {
  return client.raw as ServerWebSocket<unknown>;
}

/// Bridges the client's websocket to the service's once the service switched.
/// The client side is the server's own socket, and the service side is core's `ws` client.
/// Messages, pings, pongs and close codes pass both ways.
/// Bun answers the client's pings itself as well and has no switch to stop it.
/// A service that breaks the protocol is closed with the code `ws` picks, and the client gets the same code.
/// A refused upgrade comes back as the service's answer.
async function bridge(
  server: BunServerLike,
  request: Request,
  socket: Socket,
  upstream: string,
  target: string,
  headers: [string, string][],
): Promise<Response> {
  const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol !== "");
  const { ws: service, handshake } = openUpstream({
    socket,
    url: `ws://${upstream}${target}`,
    headers,
    protocols,
    responseMs: limits.responseMs,
    maxPayload: 0,
    signal: request.signal,
  });
  // What the service sent before the client's socket opened, in order.
  const pending: Array<(client: WSContext) => void> = [];
  let client: WSContext | undefined;
  let closed = false;
  let failed: number | undefined;
  const toClient = (pass: (client: WSContext) => void): void => {
    if (client === undefined) pending.push(pass);
    else pass(client);
  };
  service.on("message", (data, binary) => {
    const bytes = data as Buffer;
    const message = binary ? new Uint8Array(bytes) : bytes.toString("utf8");
    toClient((to) => to.send(message));
  });
  service.on("ping", (data) => toClient((to) => serverSocket(to).ping(data)));
  service.on("pong", (data) => toClient((to) => serverSocket(to).pong(data)));
  service.on("error", (error) => {
    log.debug("service host upgrade closed", { error: errorText(error) });
    failed = receiverCloseCode(error);
  });
  service.on("close", (code, reason) => {
    if (closed) return;
    closed = true;
    const sent = failed ?? code;
    toClient((to) => {
      if (sent === 1005 || sent === 1006 || sent === 1015) to.close();
      else to.close(sent, reason.toString("utf8"));
    });
  });
  const shake = await handshake;
  if (shake.kind === "refused") {
    return relay(shake.response, request.method, () => {
      shake.response.destroy();
    });
  }
  const answer = rawPairs(shake.response.rawHeaders);
  const out = new Headers();
  for (const [name, value] of answer) {
    if (["connection", "upgrade", "sec-websocket-accept", "sec-websocket-extensions"].includes(name)) continue;
    try {
      out.append(name, value);
    } catch {
      // Not representable; dropped.
    }
  }
  const protocol = answer.find(([name]) => name === "sec-websocket-protocol")?.[1] ?? "";
  const open = (): boolean => service.readyState === WebSocket.OPEN;
  const toService = (data: string | Uint8Array): void => {
    if (open()) service.send(data);
  };
  const events: WSEvents & PingEvents = {
    onOpen: (_event, ws) => {
      client = ws;
      for (const pass of pending.splice(0)) pass(ws);
    },
    onMessage: (event, _ws) => {
      const data: WSMessageReceive = event.data;
      if (typeof data === "string") toService(data);
      else if (data instanceof Blob) void data.arrayBuffer().then((bytes) => toService(new Uint8Array(bytes)));
      else toService(new Uint8Array(data as ArrayBuffer));
    },
    onPing: (data) => {
      if (open()) service.ping(Buffer.from(data));
    },
    onPong: (data) => {
      if (open()) service.pong(Buffer.from(data));
    },
    onClose: (event) => {
      if (closed) return;
      closed = true;
      if (event.code === 1006) service.terminate();
      else if (event.code === 1005 || event.code === 1015) service.close();
      else {
        try {
          service.close(event.code, event.reason);
        } catch {
          service.close(); // a code or reason ws does not send
        }
      }
    },
  };
  if (!server.upgrade(request, { headers: out, data: { events, url: new URL(request.url), protocol } })) {
    service.terminate();
    throw new ProxyError({ kind: "Http", source: new Error("the client cannot take the upgrade") });
  }
  return new Response(null);
}
