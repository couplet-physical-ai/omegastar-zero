//! Reverse proxy from `/vault/*` to Vaultwarden, including WebSocket upgrades.
//!
//! The Rust proxy opened one raw `hyper::client::conn::http1` connection per request.
//! Plain requests use core's `HttpClient`, which runs on node:http.
//!
//! The client sends no User-Agent or default Accept header.
//! It does not follow redirects, use environment proxy settings, or decompress responses.
//! Response bodies stream from Vaultwarden without decoding.
//! `poolMaxIdlePerHost: 0` opens a new connection for each request.
//! Rust dropped its connection after the exchange.
//!
//! `CONNECT_TIMEOUT` bounds connection setup at 10 s.
//! `RESPONSE_TIMEOUT` bounds the wait for the answer head at 60 s.
//! The head timer stops when headers arrive, so long bodies stream both ways.
//! A caller disconnect aborts the exchange, including its body.
//! Headers are built here.
//! Core's `setLength` uses hyper's `Client::set_length` framing.
//!
//! Hyper spliced the upgraded TCP streams byte for byte.
//! Bun owns the downstream socket and handles WebSocket frames there.
//! The tunnel relays frames between Bun and Vaultwarden.
//!
//! On Vaultwarden's side, npm ws's `Receiver` and `Sender` handle frame reads and writes.
//! Once Vaultwarden returns 101, `server.upgrade` switches the caller's request.
//! Core's `websocket` handler (hono/bun) delivers those events to `Tunnel`.
//!
//! Text and binary messages and close codes pass both ways.
//! Vaultwarden pings reach the caller, and caller pongs reach Vaultwarden.
//! Bun answers caller pings and forwards them to Vaultwarden.
//!
//! Tests pin the differences among core's client, node:http, ws, WHATWG `URL`, hyper and `http::Uri`.
//!
//! W-1: ws rejects masked frames, reserved bits and unknown opcodes from Vaultwarden.
//! It also rejects orphan continuations, invalid UTF-8 text, control frames over 125 bytes,
//! reserved close codes and messages over 64 MiB.
//! ws sends close code 1002, 1007 or 1009 to both ends.
//! Rust's splice passed malformed frames through.
//!
//! U-1..U-3: WHATWG `URL` treats `http:///vault` as host `vault`; Rust returned 400.
//! It resolves `.` and `..` path segments, lower-cases the host and drops the user name.
//! A port above 65535 returns 400 here and 502 in Rust.
//!
//! Chunk sizes for chunked request bodies use lower-case hex here; hyper used upper case.
//!
//! Vaultwarden's socket always pauses while the tunnel cannot keep up.
//! Bun's `ServerWebSocket` cannot pause the caller's socket in Bun 1.4.3.
//!
//! The 60 s plain-request head timeout includes connection setup.
//! Rust started its response timeout after connecting.
//!
//! For a host with several addresses, each is tried in turn.
//! Node moves to the next address after a few hundred milliseconds without an answer (happy eyeballs).
//! `TcpStream::connect` waited for each address to fail.
//! Both approaches stay within the 10 s connection timeout.
//!
//! llhttp accepts responses hyper refused: more than 100 headers, `transfer-encoding` on HTTP/1.0,
//! chunk extensions over 16 KiB, more than 100 trailers or trailers over 16 KiB.
//! Hyper cut off those responses.
//! llhttp returns 502 for responses hyper read: `transfer-encoding` with `content-length`,
//! repeated agreeing lengths (`2, 2` or two lines), and header lines ending in bare LF.
//!
//! A 101 response to a request without an upgrade gets no answer from core's client.
//! The head timeout returns 502 because Vaultwarden did not answer in time.

import dns from "node:dns";
import type { IncomingMessage } from "node:http";
import net from "node:net";

import type { Context } from "hono";
import { Hono } from "hono";
import type { WSEvents, WSMessageEvent } from "hono/ws";

import { z } from "zod";

import {
  type Actor,
  actorOf,
  type Answer,
  type AppState,
  bodyOf,
  ConnectTimeout,
  deserializeJson,
  dial,
  errorResponse,
  Exchange,
  ExchangeError,
  HttpClient,
  isConnectOrTimeout,
  logger,
  MAX_MESSAGE_BYTES,
  OmzError,
  type OmzEnv,
  type OutBody,
  parseIpAddr,
  type PingEvents,
  rawPairs,
  Receiver,
  receiverCloseCode,
  Sender,
  serde,
  setLength,
  upgradeHeaders,
} from "../../core/index.ts";
import { after, before, Notice } from "./notices.ts";

const log = logger("omz_vault::proxy");

/// The path prefix of the proxy, kept when forwarding because Vaultwarden runs with `DOMAIN=https://<host>/vault`.
export const PREFIX = "/vault";
/// Milliseconds to open the connection to Vaultwarden.
export const CONNECT_TIMEOUT = 10_000;
/// Milliseconds until Vaultwarden's answer head arrives.
export const RESPONSE_TIMEOUT = 60_000;
export const REGISTER_BODY_LIMIT = 64 * 1024;
/// The app sends its Vaultwarden token here, because `Authorization` carries the server session in the desktop app.
export const VAULT_AUTHORIZATION = "x-vault-authorization";
export const FORWARDED_FOR = "x-forwarded-for";
export const FORWARDED_PROTO = "x-forwarded-proto";
export const FORWARDED_HOST = "x-forwarded-host";
export const HOP_BY_HOP: readonly string[] = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
export const SESSION_COOKIE = "omz_session";

/// The connect timeout ([`CONNECT_TIMEOUT`]) and the wait for Vaultwarden's answer head ([`RESPONSE_TIMEOUT`]);
/// tests shorten them.
export const limits = { connectMs: CONNECT_TIMEOUT, responseMs: RESPONSE_TIMEOUT };

// Errors

/// The variants of the Rust `ProxyError`.
export type ProxyErrorKind =
  | "NotConfigured"
  | "BadUpstream"
  | "Uri"
  | "Header"
  | "Connect"
  | "Timeout"
  | "Http"
  | "Body"
  | "Request";

/// Why the proxy could not pass a request on. Each answers as a domain error (`IntoResponse for ProxyError`).
export class ProxyError extends Error {
  private constructor(
    readonly kind: ProxyErrorKind,
    message: string,
    readonly url: string | undefined,
    readonly authority: string | undefined,
    cause: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ProxyError";
  }

  static notConfigured(): ProxyError {
    return new ProxyError("NotConfigured", "vault.url is not set", undefined, undefined, undefined);
  }

  static badUpstream(url: string): ProxyError {
    return new ProxyError("BadUpstream", `vault.url ${url} is not an http:// URL with a host`, url, undefined, undefined);
  }

  static uri(cause: unknown): ProxyError {
    return new ProxyError("Uri", "invalid upstream URI", undefined, undefined, cause);
  }

  static header(cause: unknown): ProxyError {
    return new ProxyError("Header", "invalid forwarded header", undefined, undefined, cause);
  }

  static connect(authority: string, cause: unknown): ProxyError {
    return new ProxyError("Connect", `cannot connect to Vaultwarden at ${authority}`, undefined, authority, cause);
  }

  static timeout(): ProxyError {
    return new ProxyError("Timeout", "Vaultwarden did not answer in time", undefined, undefined, undefined);
  }

  static http(cause: unknown): ProxyError {
    return new ProxyError("Http", "HTTP exchange with Vaultwarden failed", undefined, undefined, cause);
  }

  static body(cause: unknown): ProxyError {
    return new ProxyError("Body", "cannot read the request body", undefined, undefined, cause);
  }

  static request(cause: unknown): ProxyError {
    return new ProxyError("Request", "cannot build the upstream request", undefined, undefined, cause);
  }

  /// The status, code and hint the variant answers with.
  answer(): { status: number; code: string; hint: string } {
    switch (this.kind) {
      case "NotConfigured":
      case "BadUpstream":
        return { status: 503, code: "vault_not_configured", hint: "Finish setup, or set vault.url in server.toml." };
      case "Connect":
      case "Timeout":
      case "Http":
        return { status: 502, code: "vault_unreachable", hint: "Check that the Vaultwarden container runs." };
      case "Uri":
      case "Header":
      case "Body":
      case "Request":
        return { status: 400, code: "bad_vault_request", hint: "Check the request path and headers." };
    }
  }

  /// `IntoResponse for ProxyError`: a warning, then `Error::Domain` with the variant's text as the message.
  /// When the caller already went away (`gone`), axum had dropped the handler: nothing is logged.
  intoResponse(gone?: AbortSignal): Response {
    if (gone?.aborted !== true) log.warn("vault proxy failed", { error: this.debug() });
    const { status, code, hint } = this.answer();
    return errorResponse(OmzError.domain(status, code, this.message, hint), PREFIX, gone);
  }

  /// Roughly what `{:?}` printed, for the log.
  debug(): string {
    const cause = this.cause instanceof Error ? this.cause.message : this.cause === undefined ? "" : String(this.cause);
    switch (this.kind) {
      case "BadUpstream":
        return `BadUpstream { url: ${JSON.stringify(this.url)} }`;
      case "Connect":
        return `Connect { authority: ${JSON.stringify(this.authority)}, source: ${JSON.stringify(cause)} }`;
      case "NotConfigured":
        return "NotConfigured";
      case "Timeout":
        return "Timeout(Elapsed(()))";
      default:
        return `${this.kind}(${JSON.stringify(cause)})`;
    }
  }
}

function asProxyError(error: unknown, otherwise: (cause: unknown) => ProxyError): ProxyError {
  return error instanceof ProxyError ? error : otherwise(error);
}

// Routes

/// Axum matches `/vault` and `/vault/{*rest}` against the raw percent-encoded path.
/// The catch-all requires at least one character, so `/vault/` is not a route.
/// Core's composed router returns no route for that path.
/// The handler checks raw paths and returns not found for paths Axum would not match.
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  const handler = proxy(state);
  app.all(PREFIX, handler);
  app.all(`${PREFIX}/*`, handler);
  return app;
}

/// Whether axum's `/vault` or `/vault/{*rest}` matches the raw `path`.
function routed(path: string): boolean {
  return path === PREFIX || (path.startsWith(`${PREFIX}/`) && path.length > PREFIX.length + 1);
}

/// The origin-form request target (`/path?query`) of a request URL, as the client sent it.
function requestTarget(url: string): string {
  const scheme = url.indexOf("://");
  const start = url.indexOf("/", scheme === -1 ? 0 : scheme + 3);
  if (start === -1) return "/";
  const hash = url.indexOf("#", start);
  return hash === -1 ? url.slice(start) : url.slice(start, hash);
}

/// The path of an origin-form target.
function pathOf(target: string): string {
  const query = target.indexOf("?");
  return query === -1 ? target : target.slice(0, query);
}

// Upstream

/// WHATWG `URL` parses the base URL; the authority stays as `vault.url` wrote it, as with Rust's `http::Uri`.
/// `http:///vault` is refused as an invalid URI.
/// A user name or a port above 65535 stays in the authority, and connecting to it fails.
export class Upstream {
  constructor(
    /// The authority as `vault.url` wrote it, port and case kept: `Host` and the messages.
    readonly authority: string,
    /// Where to connect (an IPv6 address without brackets).
    readonly host: string,
    /// `undefined` means `vault.url` omitted a port.
    /// Rust's `TcpStream::connect(authority)` uses no default port, so the connection fails.
    readonly port: number | undefined,
    readonly basePath: string,
    /// A user name or a port above 65535: Rust's `TcpStream::connect(authority)` could not use the authority.
    readonly unconnectable = false,
  ) {}

  /// An unset `vault.url` is `NotConfigured`. An unparsable value is `Uri`.
  /// A non-HTTP URL or one without a host is `BadUpstream`.
  /// The query is ignored, and trailing slashes are removed from the URL path.
  static parse(url: string | undefined): Upstream {
    if (url === undefined) throw ProxyError.notConfigured();
    // The authority as written, between `://` and the path. `http::Uri` refused an empty one.
    const written = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(url)?.[1];
    if (written === "") throw ProxyError.uri(new Error("invalid uri"));
    const writtenPort = written === undefined ? undefined : /:([0-9]+)$/.exec(written)?.[1];
    const bigPort = writtenPort !== undefined && Number(writtenPort) > 65535;
    let parsed: URL;
    try {
      // `URL` refuses a port above 65535, so it reads the host without it.
      parsed = new URL(bigPort ? url.replace(`${written}`, (written as string).slice(0, -writtenPort.length - 1)) : url);
    } catch (error) {
      // `http::Uri` took a bare path or `host:port` (not `http://` then: `BadUpstream`) and refused the rest.
      if (url !== "" && !url.includes("://")) throw ProxyError.badUpstream(url);
      throw ProxyError.uri(error);
    }
    if (parsed.protocol !== "http:" || parsed.host === "") throw ProxyError.badUpstream(url);
    // `URL` drops a default port; `http::Uri` kept the one written, and none when none was.
    const port = bigPort ? undefined : parsed.port || writtenPort;
    const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
    const unconnectable = bigPort || (written ?? "").includes("@");
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return new Upstream(written ?? parsed.host, host, port === undefined ? undefined : Number(port), basePath, unconnectable);
  }

  /// Builds the upstream target from the `/vault` request path and its query.
  /// Rust's `http::Uri` rejected targets without a leading slash.
  /// That includes an empty path or a query-only target when `vault.url` has no path.
  target(uri: string): string {
    const queryAt = uri.indexOf("?");
    const path = queryAt === -1 ? uri : uri.slice(0, queryAt);
    const rest = path.startsWith(PREFIX) ? path.slice(PREFIX.length) : "";
    const target = `${this.basePath}${rest}${queryAt === -1 ? "" : uri.slice(queryAt)}`;
    if (!target.startsWith("/")) throw ProxyError.uri(new Error("invalid uri"));
    return target;
  }
}

// The gate

/// What the proxy does with a request before it reaches Vaultwarden.
export type Gate = "Forward" | "Hidden" | "Registration";
export const Gate = {
  Forward: "Forward",
  /// Vaultwarden's admin pages stay on the loopback; the server reaches them directly.
  Hidden: "Hidden",
  /// Registration must come from the signed-in person the account belongs to.
  Registration: "Registration",
} as const satisfies Record<string, Gate>;

/// How many times [`judgedPath`] decodes a path at most.
const DECODE_ROUNDS = 8;

/// Decodes every valid `%XX` run of `text` and leaves the rest as it is.
function decodeEscapes(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/// The path [`gate`] judges, so that no spelling of a path reaches what its plain form may not.
/// The raw path must be valid percent-encoding, or it is `undefined` (a 400).
/// It is decoded again while that changes it, so double encoding hides nothing.
/// Empty, `.` and `..` segments are resolved, and letters are lower-cased.
/// The request still goes upstream as the caller wrote it.
export function judgedPath(path: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return undefined;
  }
  for (let round = 1; round < DECODE_ROUNDS; round++) {
    const next = decodeEscapes(decoded);
    if (next === decoded) break;
    decoded = next;
  }
  const segments: string[] = [];
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`.toLowerCase();
}

/// The gate for `method` and `path`, the form [`judgedPath`] gives.
/// `method` is compared exactly, as `http::Method` does.
export function gate(method: string, path: string): Gate {
  const admin = path === "/vault/admin" || path.startsWith("/vault/admin/");
  const register =
    path.startsWith("/vault/identity/accounts/register") || path.startsWith("/vault/api/accounts/register");
  if (admin) return Gate.Hidden;
  if (register && method === "POST") return Gate.Registration;
  return Gate.Forward;
}

/// The part of a registration body the proxy reads: `#[derive(Deserialize)] struct RegisterBody { email: String }`.
const REGISTER_BODY = serde(z.object({ email: z.string() }), { name: "RegisterBody" });

/// Lets a registration through only when its email is the caller's own.
export function mayRegister(actor: Actor, body: Uint8Array): boolean {
  let email: string;
  try {
    ({ email } = deserializeJson(body, REGISTER_BODY, { paths: false }));
  } catch {
    return false;
  }
  const data = actor.data;
  if (data.kind !== "user") return false;
  return eqIgnoreAsciiCase(data.email.trim(), email.trim());
}

/// A refusal in the shape of every API error.
export function denied(status: number, code: string, message: string, hint: string): Response {
  return errorResponse(OmzError.domain(status, code, message, hint), PREFIX);
}

// The handler

/// The proxy handler for `/vault` and `/vault/*`.
export function proxy(state: AppState): (c: Context<OmzEnv>) => Promise<Response> {
  return async (c: Context<OmzEnv>): Promise<Response> => {
    const uri = requestTarget(c.req.url);
    const path = pathOf(uri);
    if (!routed(path)) return c.notFound();
    const judged = judgedPath(path);
    if (judged === undefined) {
      return denied(400, "bad_request", "the path is not valid percent-encoding", "Check the address of the request.");
    }
    const actor = actorOf(c);
    const method = c.req.method;
    const notice = Notice.of(method, path);
    const earlier = await before(state, notice);
    let body: OutBody;
    switch (gate(method, judged)) {
      case "Forward": {
        const stream = c.req.raw.body;
        body = stream === null ? { kind: "none" } : { kind: "stream", stream };
        break;
      }
      case "Hidden":
        return denied(
          404,
          "not_found",
          "the vault admin pages are not served here",
          "Admins manage vault accounts in the app.",
        );
      case "Registration": {
        let bytes: Uint8Array;
        try {
          bytes = await buffer(c.req.raw);
        } catch (error) {
          return asProxyError(error, ProxyError.body).intoResponse(c.req.raw.signal);
        }
        if (!mayRegister(actor, bytes)) {
          return denied(
            403,
            "vault_register_forbidden",
            "you can only set up the vault account of your own email",
            "Sign in to the app as the person the vault belongs to.",
          );
        }
        body = { kind: "bytes", bytes };
        break;
      }
    }
    let forwarded: Forwarded;
    try {
      forwarded = await forward(state, c, uri, body);
    } catch (error) {
      return asProxyError(error, ProxyError.http).intoResponse(c.req.raw.signal);
    }
    if (forwarded.kind === "upgraded") return forwarded.response;
    const response = forwarded.response;
    if (response.status >= 200 && response.status <= 299) {
      try {
        await after(state, actor, notice, earlier);
      } catch (error) {
        log.warn("cannot send a vault notification", { error: String(error) });
      }
    }
    return response;
  };
}

/// The request body, at most [`REGISTER_BODY_LIMIT`] bytes (`to_bytes(body, REGISTER_BODY_LIMIT)`).
export async function buffer(request: Request): Promise<Uint8Array> {
  const body = request.body;
  if (body === null) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > REGISTER_BODY_LIMIT) throw new Error("length limit exceeded");
      chunks.push(chunk);
    }
  } catch (error) {
    throw ProxyError.body(error);
  }
  return Buffer.concat(chunks);
}

export function isUpgrade(headers: Headers): boolean {
  const value = headers.get("upgrade");
  return value !== null && toStr(value) !== undefined && value.toLowerCase() === "websocket";
}

/// Headers for Vaultwarden omit hop-by-hop headers and server credentials, then add X-Forwarded-* values.
/// Names are lower case and ordered as Bun lists the incoming headers.
///
/// Bun joins repeated header lines into one value, such as `a, b`. Hyper kept each line.
/// The proxy removes server credentials from each comma-separated item in joined Authorization values.
/// Rust removed the entire line that held a server credential.
/// The app's `x-vault-authorization` token uses this filter too.
/// Server credentials are removed from both upstream authorization headers.
export function upstreamHeaders(
  incoming: Headers,
  forwardedHost: string | undefined,
  client: string | undefined,
  upstream: string,
): [string, string][] {
  const upgrade = isUpgrade(incoming);
  const headers = new HeaderList();
  for (const [name, value] of incoming) {
    const hop = HOP_BY_HOP.includes(name);
    const keep = !hop || (upgrade && name === "upgrade");
    if (!keep || name.startsWith("x-forwarded-")) continue;
    const kept = name === "authorization" ? withoutServerCredentials(value) : value;
    if (kept !== undefined) headers.append(name, kept);
  }
  const token = incoming.get(VAULT_AUTHORIZATION);
  if (token !== null) {
    headers.remove(VAULT_AUTHORIZATION);
    const kept = withoutServerCredentials(token);
    if (kept === undefined) headers.remove("authorization");
    else headers.insert("authorization", kept);
  }
  headers.remove("cookie");
  const cookies: string[] = [];
  const cookie = incoming.get("cookie");
  if (cookie !== null && toStr(cookie) !== undefined) cookies.push(cookie);
  const kept = withoutSessionCookie(cookies.join("; "));
  if (kept !== "") headers.insert("cookie", headerValue(kept));
  if (upgrade) headers.insert("connection", "upgrade");
  headers.insert("host", headerValue(upstream));
  headers.insert(FORWARDED_PROTO, "https");
  if (forwardedHost !== undefined) headers.insert(FORWARDED_HOST, headerValue(forwardedHost));
  if (client !== undefined) headers.insert(FORWARDED_FOR, headerValue(client));
  return headers.entries();
}

/// `Authorization` that belongs to this server (a session, an API key or the setup token) never reaches Vaultwarden.
export function isServerCredential(name: string, value: string): boolean {
  return name.toLowerCase() === "authorization" && isServerToken(value);
}

/// This server recognizes `Setup …` and `Bearer` values whose trimmed token starts with `omz_`.
/// Its reader trims whitespace after `Bearer `.
/// That makes `Bearer  omz_…` a server credential.
/// Rust's proxy only matched `Bearer omz_`, so it forwarded the double-space form.
/// Non-visible-ASCII values also pass this check.
/// Rust forwarded them even when they held this server's token.
function isServerToken(value: string): boolean {
  return value.startsWith("Setup ") || (value.startsWith("Bearer ") && value.slice(7).trim().startsWith("omz_"));
}

/// Filters server-owned tokens from Authorization.
/// If none match, the original value is returned unchanged.
///
/// Only server credentials produce `undefined`.
/// Other comma-separated items survive Bun's joined header value.
export function withoutServerCredentials(value: string): string | undefined {
  const elements = value.split(",").map((element) => element.trim());
  if (!elements.some(isServerToken)) return value;
  const kept = elements.filter((element) => element !== "" && !isServerToken(element));
  return kept.length === 0 ? undefined : kept.join(", ");
}

export function withoutSessionCookie(cookie: string): string {
  return cookie
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => {
      if (pair === "") return false;
      const at = pair.indexOf("=");
      return at === -1 || pair.slice(0, at).trim() !== SESSION_COOKIE;
    })
    .join("; ");
}

/// The host the caller used: its `Host` header. (axum preferred the authority of an absolute-form request target,
/// which Bun folds into the `Host` it builds the URL from.)
export function publicHost(request: Request): string | undefined {
  const host = request.headers.get("host");
  return host === null ? undefined : toStr(host);
}

/// `HeaderValue::to_str`: the value when it holds only visible ASCII and tabs.
function toStr(value: string): string | undefined {
  return /^[\t\x20-\x7e]*$/.test(value) ? value : undefined;
}

/// `HeaderValue::from_str`: no control characters but tabs.
function headerValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(value)) throw ProxyError.header(new Error("failed to parse header value"));
  return value;
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/// Rust's `str::eq_ignore_ascii_case`, kept for the registration gate: `toLowerCase()` would also take emails
/// that differ in the case of a letter beyond ASCII (`À@x` for `à@x`), which Rust refused.
function eqIgnoreAsciiCase(a: string, b: string): boolean {
  return a.length === b.length && asciiLower(a) === asciiLower(b);
}

/// The part of `http::HeaderMap` the proxy uses: `append`, `insert` (replaces every value, keeps the position)
/// and `remove`.
class HeaderList {
  #entries: [string, string][] = [];

  append(name: string, value: string): void {
    this.#entries.push([name, value]);
  }

  insert(name: string, value: string): void {
    const at = this.#entries.findIndex(([n]) => n === name);
    if (at === -1) {
      this.#entries.push([name, value]);
      return;
    }
    this.#entries = this.#entries.filter(([n], i) => n !== name || i === at);
    this.#entries[at] = [name, value];
  }

  remove(name: string): void {
    this.#entries = this.#entries.filter(([n]) => n !== name);
  }

  entries(): [string, string][] {
    return this.#entries.map(([n, v]) => [n, v]);
  }
}

// Forwarding

/// What [`forward`] made of a request: Vaultwarden's answer, or a WebSocket tunnel already set up.
export type Forwarded = { kind: "response"; response: Response } | { kind: "upgraded"; response: Response };

/// How the connection to Vaultwarden looks a host name up: `getaddrinfo`, every address tried in turn until one
/// answers (`<str as ToSocketAddrs>` and `TcpStream::connect`). Tests replace `lookup`.
export const resolver: { lookup: net.LookupFunction } = { lookup: dns.lookup };

const lookup: net.LookupFunction = (host, options, callback) => resolver.lookup(host, options, callback);

let vaultHttp: { connectMs: number; client: HttpClient } | undefined;

/// Plain requests use core's client with these transport settings.
/// It sends no User-Agent or default Accept header.
/// It follows no redirects and ignores environment proxy settings.
/// `poolMaxIdlePerHost: 0` opens a separate connection for each request.
/// This prevents reuse after Vaultwarden has closed a connection.
/// `limits.connectMs` bounds connection setup.
/// No total timeout applies; `limits` bounds only the answer-head wait.
function vaultClient(): HttpClient {
  if (vaultHttp?.connectMs !== limits.connectMs) {
    const client = new HttpClient({
      userAgent: null,
      redirect: "none",
      defaultAccept: false,
      connectTimeoutMs: limits.connectMs,
      noProxy: true,
      poolMaxIdlePerHost: 0,
      lookup,
    });
    vaultHttp = { connectMs: limits.connectMs, client };
  }
  return vaultHttp.client;
}

/// Sends requests to Vaultwarden. A 101 response starts a WebSocket tunnel; other answers pass through.
export async function forward(state: AppState, c: Context<OmzEnv>, uri: string, body: OutBody): Promise<Forwarded> {
  const upstream = Upstream.parse(state.config().vault.url);
  const request = c.req.raw;
  const peer = c.get("peer");
  const caller = peer === undefined ? undefined : (parseIpAddr(peer.address) ?? peer.address);
  const headers = upstreamHeaders(request.headers, publicHost(request), caller, upstream.authority);
  const target = upstream.target(uri);
  const { authority, host, port } = upstream;
  if (port === undefined || upstream.unconnectable) throw ProxyError.connect(authority, new Error("invalid socket address"));
  const downstream = isUpgrade(request.headers);
  // Bun negotiates the caller's extensions itself and the tunnel relays plain frames, so Vaultwarden is offered
  // none (hyper spliced bytes and left that negotiation to the two ends).
  const outgoing = downstream ? headers.filter(([name]) => name !== "sec-websocket-extensions") : headers;
  const sent = setLength(request.method, outgoing, body);
  if (downstream) return exchangeUpgrade(c, upstream, port, target, outgoing, sent);
  const url = `http://${net.isIPv6(host) ? `[${host}]` : host}:${port}${target}`;
  const head = new AbortController();
  const timer = setTimeout(() => head.abort(ProxyError.timeout()), limits.responseMs);
  let answer: Response;
  try {
    answer = await vaultClient().fetch(url, {
      method: request.method,
      headers: outgoing,
      body: sent.kind === "none" ? undefined : sent.kind === "bytes" ? sent.bytes : sent.stream,
      signal: AbortSignal.any([request.signal, head.signal]),
    });
  } catch (error) {
    throw failure(error, authority, request.signal);
  } finally {
    clearTimeout(timer);
  }
  const relayed = new Headers(answer.headers);
  for (const name of HOP_BY_HOP) relayed.delete(name);
  return { kind: "response", response: new Response(relayBody(answer.body), { status: answer.status, headers: relayed }) };
}

/// Core client failures map to Rust's `ProxyError` variants.
/// A connect or answer-head timeout becomes `Timeout`.
/// Failure to open a connection becomes `Connect`.
/// Errors after the request starts become `Http`.
function failure(error: unknown, authority: string, gone: AbortSignal): ProxyError {
  if (error instanceof ProxyError) return error;
  if (gone.aborted) return ProxyError.http(error);
  if (error instanceof ConnectTimeout) return ProxyError.timeout();
  if (isConnectOrTimeout(error)) return ProxyError.connect(authority, error);
  return ProxyError.http(error);
}

/// A failed proxykit step maps to the Rust error variant as follows.
/// Timeouts become `Timeout`; connection errors become `Connect`.
/// If node:http cannot write the head, its error code selects `Header`, `Uri` or `Request`.
/// Errors after the head become `Http`.
function fromKit(error: unknown, authority: string): ProxyError {
  if (!(error instanceof ExchangeError)) return asProxyError(error, ProxyError.http);
  switch (error.kind) {
    case "connect":
      return ProxyError.connect(authority, error.cause);
    case "timeout":
      return ProxyError.timeout();
    case "request": {
      const code = (error.cause as { code?: unknown } | undefined)?.code;
      if (code === "ERR_INVALID_CHAR" || code === "ERR_INVALID_HTTP_TOKEN") return ProxyError.header(error.cause);
      return code === "ERR_UNESCAPED_CHARACTERS" ? ProxyError.uri(error.cause) : ProxyError.request(error.cause);
    }
    case "http":
    case "gone":
      return ProxyError.http(error.cause);
  }
}

/// The caller reads Vaultwarden's body as needed. Cancelling the read drops the connection.
/// If Vaultwarden closes mid-body, the stream ends with an error, as hyper's server did.
/// Rust logged the connection-task failure at debug level.
/// Bun requires an error value for a failed body stream; this stream passes no reason.
function relayBody(body: ReadableStream<Uint8Array> | null): ReadableStream<Uint8Array> | null {
  if (body === null) return null;
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (error) {
          log.debug("vault upstream connection closed", { error: String(error) });
          controller.error(undefined);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

// WebSocket upgrades: a proxykit exchange, which hands over the switched connection

/// WebSocket requests use a dedicated connection and send the headers exactly as built by `Exchange`.
/// Connection setup is bounded by `limits.connectMs`.
/// The answer head is bounded by `limits.responseMs` after the connection opens, as in Rust.
/// If the caller disconnects before the switch, the connection closes.
/// After the switch, `Tunnel` closes each side when the other ends.
/// Status 101 starts `Tunnel`; other answers return with Vaultwarden's status, headers and body.
async function exchangeUpgrade(
  c: Context<OmzEnv>,
  upstream: Upstream,
  port: number,
  target: string,
  headers: [string, string][],
  body: OutBody,
): Promise<Forwarded> {
  const request = c.req.raw;
  const socket = await connect(upstream, port, request.signal);
  let exchange: Exchange;
  let answer: Answer;
  try {
    exchange = new Exchange({ socket, method: request.method, target, headers, body, responseMs: limits.responseMs, signal: request.signal });
    answer = await exchange.answer;
  } catch (error) {
    throw fromKit(error, upstream.authority);
  }
  if (answer.kind === "response") {
    return { kind: "response", response: answered(request.method, answer.response, () => exchange.abort()) };
  }
  return { kind: "upgraded", response: tunnel(c, new Tunnel(answer.socket, answer.head), answer.response) };
}

/// Connects to the authority within `limits.connectMs`.
/// DNS names use `resolver`, and every returned address is tried in turn.
/// IP addresses are dialed directly.
async function connect(upstream: Upstream, port: number, gone: AbortSignal): Promise<net.Socket> {
  const started = performance.now();
  let hosts = [upstream.host];
  if (net.isIP(upstream.host) === 0) {
    try {
      hosts = await new Promise<string[]>((resolve, reject) => {
        resolver.lookup(upstream.host, { all: true }, (error, found) => {
          if (error !== null) reject(error);
          else resolve(typeof found === "string" ? [found] : found.map((entry) => entry.address));
        });
      });
    } catch (error) {
      throw ProxyError.connect(upstream.authority, error);
    }
  }
  try {
    return await dial(hosts, port, Math.max(0, limits.connectMs - (performance.now() - started)), gone);
  } catch (error) {
    throw fromKit(error, upstream.authority);
  }
}

/// When Vaultwarden declines a WebSocket switch, its status, non-hop-by-hop headers and body go to the caller.
/// The body streams as it arrives.
/// `HEAD`, 204 and 304 responses have no body.
/// `abort` closes the connection if the caller disconnects or the body fails.
function answered(method: string, incoming: IncomingMessage, abort: () => void): Response {
  const status = incoming.statusCode ?? 0;
  if (status < 200 || status > 599) {
    abort();
    throw ProxyError.http(new Error(`cannot relay status ${status}`));
  }
  const headers = new Headers();
  for (const [name, value] of rawPairs(incoming.rawHeaders)) {
    if (!HOP_BY_HOP.includes(name)) headers.append(name, value);
  }
  if (method === "HEAD" || status === 204 || status === 304) {
    incoming.resume();
    return new Response(null, { status, headers });
  }
  return new Response(bodyOf(incoming, abort), { status, headers });
}

// WebSocket tunnel

/// The part of Bun's `Server` the tunnel needs.
interface Upgrader {
  upgrade(request: Request, options: { data: TunnelData; headers: Headers }): boolean;
}

/// Hono's WebSocket events plus the ping, pong and drain events core's `websocket` handler delivers.
export type TunnelEvents = WSEvents<unknown> & PingEvents;

/// `ws.data` as core's `websocket` handler (hono/bun) reads it: the events of one connection.
export interface TunnelData {
  events: TunnelEvents;
  url: URL;
  protocol: string;
}

/// The part of Bun's `ServerWebSocket` the tunnel needs (`pause`/`resume` only where Bun has them: not 1.4.3).
interface DownstreamSocket {
  send(data: string | Uint8Array): number;
  ping(data?: Uint8Array): number;
  close(code?: number, reason?: string): void;
  terminate(): void;
  getBufferedAmount(): number;
  pause?: () => void;
  resume?: () => void;
}

/// Headers of Vaultwarden's 101 that Bun writes itself on the downstream 101.
const BUN_OWNS = new Set([
  "connection",
  "upgrade",
  "sec-websocket-accept",
  "sec-websocket-extensions",
  "date",
  "content-length",
  "transfer-encoding",
]);

/// How long the caller's socket has to open after Vaultwarden returns 101.
/// The tunnel drops Vaultwarden's connection when that timeout expires.
const OPEN_TIMEOUT = 10_000;
/// How long Vaultwarden may take to close its connection after the tunnel sent it a close frame.
const CLOSE_GRACE = 10_000;
/// Above this many bytes waiting on one side, the tunnel stops reading the other side until they are out.
const TUNNEL_HIGH_WATER = 1024 * 1024;

/// The Bun server behind the request: `c.env.server` as core's listeners pass it (or `c.env` itself, as
/// hono/bun's `getBunServer` also accepts), when it can upgrade.
function bunServer(c: Context<OmzEnv>): Upgrader | undefined {
  const env: unknown = c.env;
  if (env === null || typeof env !== "object") return undefined;
  const inner = "server" in env ? (env as { server: unknown }).server : undefined;
  const server: unknown = inner ?? env;
  if (server === null || typeof server !== "object") return undefined;
  return typeof (server as Partial<Upgrader>).upgrade === "function" ? (server as Upgrader) : undefined;
}

/// Vaultwarden switched protocols: upgrades the caller's request with Vaultwarden's 101 headers and starts
/// relaying frames (Rust: `tokio::spawn(tunnel(downstream, upstream))` and the 101 back to the caller). The 101
/// carries what the layers around the router put on every answer ([`upgradeHeaders`]), as axum's did.
/// Needs core's listener to pass `{ server, … }` as the env and give `Bun.serve` core's `websocket` handler.
/// Whatever fails here drops the connection to Vaultwarden.
function tunnel(c: Context<OmzEnv>, relay: Tunnel, answer: IncomingMessage): Response {
  try {
    const headers = new Headers();
    for (const [name, value] of rawPairs(answer.rawHeaders)) {
      if (!BUN_OWNS.has(name)) headers.append(name, value);
    }
    for (const [name, value] of Object.entries(upgradeHeaders(c))) headers.set(name, value);
    const server = bunServer(c);
    const protocol = c.req.header("sec-websocket-protocol")?.split(",")[0]?.trim() ?? "";
    // `c.req.url` has no origin when the caller's `Host` is not one (Bun keeps the bare path then).
    const url = URL.parse(c.req.url) ?? URL.parse(requestTarget(c.req.url), "http://localhost") ?? new URL("http://localhost/");
    const data: TunnelData = { events: relay.events(), url, protocol };
    if (server === undefined || !server.upgrade(c.req.raw, { data, headers })) {
      throw new Error("the request cannot be upgraded to a WebSocket here");
    }
    relay.start();
    return new Response(null, { status: 101 });
  } catch (error) {
    relay.drop();
    throw asProxyError(error, ProxyError.http);
  }
}

/// Relays frames between the caller's Bun socket and Vaultwarden's switched connection.
/// Core's handler provides the caller socket; npm ws's `Receiver` and `Sender` frame Vaultwarden's side.
///
/// Messages pass whole, and close frames preserve their code and reason.
/// Vaultwarden pings reach the caller. Caller pings and pongs reach Vaultwarden.
/// Bun answers caller pings too, so Vaultwarden's pongs stop at this tunnel.
///
/// Either side ending closes the other, as with the spliced TCP streams.
/// Invalid Vaultwarden frames fail both sides with ws's close code (W-1).
///
/// If one side has over `TUNNEL_HIGH_WATER` unsent bytes, reads pause on the other side.
/// Vaultwarden's socket pauses directly.
/// Bun pauses the caller's socket only when its API exposes `pause`.
/// Backpressure slows a recipient instead of filling memory or losing messages.
export class Tunnel {
  readonly #socket: net.Socket;
  /// What came after Vaultwarden's 101 head, read first.
  readonly #head: Buffer;
  readonly #receiver = new Receiver({ isServer: false, maxPayload: MAX_MESSAGE_BYTES });
  readonly #sender: Sender;
  #downstream: DownstreamSocket | undefined;
  #downstreamClosed = false;
  /// A close frame went to Vaultwarden, or the connection is gone.
  #upstreamClosed = false;
  /// Vaultwarden's close frame came, a frame broke the protocol, or the connection ended: nothing more is read.
  #upstreamDone = false;
  /// The receiver holds bytes it has not taken yet.
  #receiverFull = false;
  /// The caller's socket stopped reading because Vaultwarden is slow to take what it sent.
  #paused = false;
  #openTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(socket: net.Socket, head: Buffer) {
    this.#socket = socket;
    this.#head = head;
    this.#sender = new Sender(socket);
    const receiver = this.#receiver;
    receiver.on("message", (data: Buffer, binary: boolean) => {
      this.#toDownstream((down) => down.send(binary ? data : data.toString("utf8")));
    });
    receiver.on("ping", (data: Buffer) => this.#toDownstream((down) => down.ping(data)));
    receiver.on("conclude", (code: number, reason: Buffer) => this.#closed(code === 1005 ? undefined : code, reason));
    receiver.on("error", (error: Error) => {
      log.debug("vault websocket closed", { error: String(error) });
      this.#closed(receiverCloseCode(error), Buffer.alloc(0));
    });
    receiver.on("drain", () => {
      this.#receiverFull = false;
      this.#flow();
    });
  }

  /// The hono events for core's `websocket` handler.
  events(): TunnelEvents {
    return {
      onOpen: (_event, ws) => this.#opened(ws.raw as DownstreamSocket),
      onMessage: (event: WSMessageEvent) => this.#message(event.data),
      onPing: (data: Uint8Array) => this.#toUpstream((sender) => sender.ping(data, true)),
      onPong: (data: Uint8Array) => this.#toUpstream((sender) => sender.pong(data, true)),
      onDrain: () => this.#flow(),
      onClose: (event: CloseEvent) => this.#downstreamGone(event.code, event.reason),
      onError: () => this.#downstreamGone(1006, ""),
    };
  }

  /// Gives the caller's socket [`OPEN_TIMEOUT`] to open.
  start(): void {
    this.#openTimer = setTimeout(() => {
      if (this.#downstream !== undefined || this.#downstreamClosed) return;
      this.#downstreamClosed = true;
      this.drop();
    }, OPEN_TIMEOUT);
  }

  /// Drops the connection to Vaultwarden.
  drop(): void {
    this.#upstreamClosed = true;
    this.#socket.destroy();
  }

  /// The caller's socket is open: Vaultwarden's side starts to flow, the bytes that came with its 101 first.
  #opened(down: DownstreamSocket): void {
    clearTimeout(this.#openTimer);
    this.#downstream = down;
    if (this.#downstreamClosed) return void down.terminate();
    const socket = this.#socket;
    socket.on("data", (chunk: Buffer) => this.#read(chunk));
    socket.on("close", () => this.#upstreamGone());
    socket.on("error", (error: Error) => log.debug("vault websocket closed", { error: String(error) }));
    socket.on("drain", () => {
      if (!this.#paused) return;
      this.#paused = false;
      if (!this.#downstreamClosed) down.resume?.();
    });
    if (this.#head.length > 0) this.#read(this.#head);
    if (socket.destroyed) this.#upstreamGone();
    else this.#flow();
  }

  #read(chunk: Buffer): void {
    if (this.#upstreamDone) return;
    if (!this.#receiver.write(chunk)) this.#receiverFull = true;
    this.#flow();
  }

  /// Reads from Vaultwarden while the receiver and caller's socket can accept data.
  /// Reading starts after the caller's socket opens.
  #flow(): void {
    const socket = this.#socket;
    const behind = this.#receiverFull || (this.#downstream?.getBufferedAmount() ?? 0) > TUNNEL_HIGH_WATER;
    if (behind && !this.#upstreamDone) socket.pause();
    else if (this.#downstream !== undefined && socket.isPaused()) socket.resume();
  }

  #toDownstream(action: (down: DownstreamSocket) => void): void {
    const down = this.#downstream;
    if (down !== undefined && !this.#downstreamClosed) action(down);
  }

  /// A message of the caller goes on to Vaultwarden.
  #message(data: unknown): void {
    let payload: string | Uint8Array;
    if (typeof data === "string") payload = data;
    else if (data instanceof ArrayBuffer) payload = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) payload = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else return;
    this.#toUpstream((sender) => sender.send(payload, { binary: typeof payload !== "string", fin: true, mask: true }));
  }

  /// Sends a frame to Vaultwarden.
  /// When more than `TUNNEL_HIGH_WATER` bytes wait, Bun pauses the caller's socket if `pause` is available.
  /// Reading resumes when Vaultwarden drains the connection.
  #toUpstream(write: (sender: Sender) => void): void {
    if (this.#upstreamClosed) return;
    write(this.#sender);
    if (!this.#paused && this.#socket.writableLength > TUNNEL_HIGH_WATER && this.#downstream?.pause !== undefined) {
      this.#paused = true;
      this.#downstream.pause();
    }
  }

  /// Vaultwarden's close code and reason go to the caller.
  /// A close without a code stays code-free on the caller's side.
  /// Protocol errors use ws's close code.
  /// The tunnel sends the close response back to Vaultwarden.
  #closed(code: number | undefined, reason: Buffer): void {
    if (this.#upstreamDone) return;
    this.#upstreamDone = true;
    const text = reason.toString("utf8");
    this.#toDownstream((down) => closeSocket(down, code, text));
    this.#sendClose(code, reason);
  }

  /// Sends one close frame to Vaultwarden, then ends this side.
  /// Waits up to `CLOSE_GRACE` for Vaultwarden to close its connection.
  #sendClose(code: number | undefined, reason: string | Uint8Array): void {
    if (this.#upstreamClosed) return;
    this.#upstreamClosed = true;
    const socket = this.#socket;
    const shutdown = (error?: Error | null): void => {
      if (error !== undefined && error !== null) return void socket.destroy();
      if (socket.destroyed) return;
      const timer = setTimeout(() => socket.destroy(), CLOSE_GRACE);
      socket.once("close", () => clearTimeout(timer));
      socket.end();
    };
    try {
      this.#sender.close(code, reason, true, shutdown);
    } catch {
      socket.destroy();
    }
  }

  /// The caller's socket closed: its code goes on (1005 as a close without code, 1006 as a dropped connection).
  #downstreamGone(code: number, reason: string): void {
    if (this.#downstreamClosed) return;
    this.#downstreamClosed = true;
    clearTimeout(this.#openTimer);
    if (this.#upstreamClosed) return;
    if (code === 1005) this.#sendClose(undefined, "");
    else if (code === 1006 || code === 1015 || code < 1000 || code > 4999) this.drop();
    else this.#sendClose(code, reason);
  }

  /// A Vaultwarden close frame ends the clean close.
  /// If the connection ends without a close frame, the caller's socket drops, as with the spliced TCP stream.
  #upstreamGone(): void {
    this.#upstreamClosed = true;
    if (this.#upstreamDone) return;
    this.#upstreamDone = true;
    this.#toDownstream((down) => down.terminate());
  }
}

function closeSocket(socket: DownstreamSocket, code: number | undefined, reason: string): void {
  try {
    if (code === undefined) socket.close();
    else socket.close(code, reason);
  } catch {
    socket.terminate();
  }
}
