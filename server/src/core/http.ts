//! The client sends requests to bundled services and external hosts. Its Rust counterpart is `reqwest::Client`.
//! [`http-transport.ts`](./http-transport.ts) opens connections with `node:http` and `node:https`.
//!
//! Requests keep caller headers. The client adds `accept: */*` and its configured `user-agent` when absent.
//! Bodies remain unchanged. The client does not decompress them or request `accept-encoding`.
//!
//! Redirect behavior matches reqwest: at most 10 redirects, POST becomes GET for 301 and 302, and status 303
//! changes every method except HEAD to GET. Credentials are dropped when the origin changes.
//! Redirects add a `referer` header. Connections use HTTP/1.1.
//!
//! A pooled connection is reused only after the event loop reads pending data, as hyper's connection task does
//! before writing. A connection closed by the server before the write receives no request bytes.
//! The request moves to another connection, regardless of method or body, matching hyper's canceled-request retry.
//!
//! A pooled connection reset after request bytes are sent triggers one retry only for an idempotent method: GET,
//! HEAD, OPTIONS, PUT, DELETE, or TRACE. The request must have no streamed body and no response yet.
//! POST and PATCH requests fail because the server may have acted before the reset.
//! [`wasResent`] reports a failed request written twice. A request retried before any bytes were sent counts once.
//!
//! Header names are lower-case. Values retain every byte, including leading or trailing spaces and tabs.
//! Headers follow reqwest's `HeaderMap` order. Repeated caller names stay together at the first occurrence.
//!
//! The body's Content-Type follows caller headers. Multipart `content-length` follows its Content-Type.
//! Client defaults come next, followed by `host` and then a known body length.
//! The client adds no `connection` header. Empty bodies have no Content-Length, matching hyper.


import http from "node:http";
import https from "node:https";
import { type Duplex, Readable } from "node:stream";

import { markHttpError } from "./error.ts";
import type { MultipartForm } from "./http-multipart.ts";
import { Proxies } from "./http-proxy.ts";
import { type ConnectOptions, CONNECT_TIMEOUT_MS, PlainAgent, ProxyTunnelError, SecureAgent, SIGNAL } from "./http-transport.ts";
import { USER_AGENT } from "./version.ts";

export { NoProxy, parseProxy, Proxies } from "./http-proxy.ts";
export {
  captureLeafCertificate,
  CertificateRefused,
  CONNECT_TIMEOUT_MS,
  ConnectTimeout,
  PinMismatch,
  POOL_IDLE_TIMEOUT_MS,
  ProxyTunnelError,
  webpkiLeafRefusal,
} from "./http-transport.ts";

/// Default total time of one request of the core client, as its `timeout(60s)`.
export const REQUEST_TIMEOUT_MS = 60_000;
/// Most redirects one request follows, as reqwest's `redirect::Policy::default()`.
export const MAX_REDIRECTS = 10;
/// Largest response head read: hyper's read buffer (`8192 + 4096 * 100` bytes).
const MAX_HEADER_BYTES = 8192 + 4096 * 100;

/// A request body accepted by `fetch` or `MultipartForm`.
/// The Rust builder method is `RequestBuilder::multipart`.
export type HttpBody = NonNullable<RequestInit["body"]> | MultipartForm | null;

/// Request headers can be `Headers`, a plain object, `[name, value]` pairs, or a `Map`.
/// WHATWG `Headers` values are already trimmed. Names match without case. Other values stay as supplied.
export type HttpHeaders = NonNullable<RequestInit["headers"]> | ReadonlyMap<string, string | readonly string[]> | Iterable<readonly [string, string]>;

export interface HttpInit extends Omit<RequestInit, "body" | "headers"> {
  /// Headers follow the order defined by [`HttpHeaders`], with values preserved byte for byte.
  headers?: HttpHeaders;
  /// The body. Strings, bytes, and `Blob` pass through without a Content-Type, matching `RequestBuilder::body`.
  /// `URLSearchParams` adds `application/x-www-form-urlencoded` unless a type is set, matching `form`.
  /// `FormData` and `MultipartForm` add their multipart Content-Type.
  /// `ReadableStream` uses chunked transfer unless the request sets Content-Length.
  body?: HttpBody;
  /// Total request time in milliseconds, including the body, matching `RequestBuilder::timeout`.
  /// Defaults to the client's timeout.
  timeoutMs?: number;
}

/// More redirects than the policy allows; `url` is the last one followed.
export class RedirectError extends Error {
  constructor(url: string) {
    super(`too many redirects: ${url}`);
    this.name = "RedirectError";
  }
}

/// A URL whose scheme is not `http` or `https`.
export class BadScheme extends Error {
  constructor(url: string) {
    super(`URL scheme is not allowed: ${url}`);
    this.name = "BadScheme";
  }
}

/// Which redirects to follow: up to 10 (`Policy::default()`), none (`Policy::none()`), or up to `n`
/// (`Policy::limited(n)`).
export type RedirectPolicy = "follow10" | "none" | number;

/// The `reqwest::ClientBuilder` settings the Rust code used. Anything unset is reqwest's default: no
/// User-Agent, no timeouts, 10 redirects with a Referer, the platform's trusted roots, the environment's proxies.
export interface HttpClientOptions {
  /// `user_agent`; `null` or unset sends no User-Agent header.
  userAgent?: string | null;
  /// `timeout`: total time of each request, body included.
  timeoutMs?: number;
  /// `connect_timeout`: name lookup, TCP, the proxy tunnel and the TLS handshake together.
  connectTimeoutMs?: number;
  /// `redirect`.
  redirect?: RedirectPolicy;
  /// `referer`: send a Referer when following a redirect (on by default).
  referer?: boolean;
  /// `add_root_certificate`: more trusted roots, PEM text or DER bytes.
  ca?: string | Buffer | (string | Buffer)[];
  /// Accepts the leaf certificate with the configured SHA-256 fingerprint in lower-case hex.
  /// Hostname, issuer, and dates do not affect pinned clients in the profile and setup crates.
  pinned?: string;
  /// `danger_accept_invalid_certs`.
  acceptInvalidCerts?: boolean;
  /// `default_headers`: sent unless the request sets the same name.
  defaultHeaders?: Record<string, string> | [string, string][];
  /// `false` sends no `accept: */*` of the client's own (a reverse proxy forwards the request as built).
  defaultAccept?: boolean;
  /// `pool_max_idle_per_host`; 0 closes each connection after its exchange.
  poolMaxIdlePerHost?: number;
  /// `no_proxy`: ignore the proxy environment variables.
  noProxy?: boolean;
  /// Name resolution for direct connections, as `net.connect`'s `lookup` (`resolve_to_addrs`, `dns_resolver`).
  lookup?: ConnectOptions["lookup"];
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/// Headers reqwest drops when a redirect leaves the host, port or scheme.
const SENSITIVE = ["authorization", "cookie", "cookie2", "proxy-authorization", "www-authenticate"];
/// Headers dropped when a redirect turns the request into a GET without a body.
const PAYLOAD = ["content-type", "content-length", "content-encoding", "transfer-encoding"];

/// Methods whose request is sent once more after a pooled connection was reset under it (RFC 9110's idempotent ones).
const IDEMPOTENT = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE", "TRACE"]);

/// Errors of requests whose bytes went out twice (the stale-connection resend, then a failure).
const RESENT = new WeakSet<object>();

/// Returns `true` when an idempotent request failed after two writes: the initial pooled write and one retry.
/// Do not send a failed request again after both writes.
/// A retry after the pooled connection closed before any request byte was sent counts as one write.
export function wasResent(error: unknown): boolean {
  return typeof error === "object" && error !== null && RESENT.has(error);
}

/// Request headers as `[lower-case name, value]` pairs in sending order (`HeaderMap` semantics: a name set again
/// keeps its first place).
class HeaderList {
  pairs: [string, string][];

  constructor(pairs: [string, string][] = []) {
    this.pairs = pairs;
  }

  has(name: string): boolean {
    return this.pairs.some(([n]) => n === name);
  }

  /// `HeaderMap::insert`: `value` replaces every value of `name` at its first place, or goes last.
  set(name: string, value: string): void {
    const at = this.pairs.findIndex(([n]) => n === name);
    if (at < 0) {
      this.pairs.push([name, value]);
      return;
    }
    this.pairs = this.pairs.filter(([n], i) => n !== name || i === at);
    this.pairs[at] = [name, value];
  }

  /// Adds `name` last when absent, matching `entry(name).or_insert(value)`.
  setDefault(name: string, value: string): void {
    if (!this.has(name)) this.pairs.push([name, value]);
  }

  delete(name: string): void {
    this.pairs = this.pairs.filter(([n]) => n !== name);
  }
}

/// Converts `input` to lower-case `[name, value]` pairs and preserves values.
/// Throws `TypeError` for invalid header names or control characters other than tab in values.
function headerPairs(input: HttpHeaders | Record<string, string | readonly string[]> | undefined | null): [string, string][] {
  const pairs: [string, string][] = [];
  const add = (name: unknown, value: unknown): void => {
    for (const one of Array.isArray(value) ? (value as unknown[]) : [value]) {
      const key = String(name);
      const text = String(one);
      http.validateHeaderName(key);
      http.validateHeaderValue(key, text);
      pairs.push([key.toLowerCase(), text]);
    }
  };
  if (input === undefined || input === null) return pairs;
  if (input instanceof Headers || input instanceof Map || Symbol.iterator in Object(input)) {
    for (const entry of input as Iterable<unknown>) {
      if (input instanceof Map || input instanceof Headers) {
        const [name, value] = entry as [unknown, unknown];
        add(name, value);
        continue;
      }
      const pair = [...(entry as Iterable<unknown>)];
      if (pair.length !== 2) throw new TypeError("header pairs need a name and a value");
      add(pair[0], pair[1]);
    }
    return pairs;
  }
  for (const [name, value] of Object.entries(input)) add(name, value);
  return pairs;
}

/// A body ready to send: bytes (which a 307, 308 or a closed pooled connection can send again) or a stream.
type Body = Uint8Array | ReadableStream<Uint8Array> | undefined;

/// Detects multipart forms by their `toFormData` method without importing multipart code.
/// The CLI can import the HTTP client without loading the multipart module.
function isMultipart(body: unknown): body is MultipartForm {
  return typeof (body as Partial<MultipartForm> | null)?.toFormData === "function";
}

/// Prepares body bytes and sets the Content-Type selected by the builder method.
/// Strings, bytes, and Blobs do not set a Content-Type. `MultipartForm` uses its contained `FormData`.
/// Multipart forms set `content-length` after Content-Type, matching `RequestBuilder::multipart`.
async function prepare(given: HttpBody | undefined, headers: HeaderList): Promise<Body> {
  if (given === null || given === undefined) return undefined;
  if (given instanceof ReadableStream) return given;
  const body = isMultipart(given) ? given.toFormData() : given;
  let type: string | null = null;
  let bytes: Uint8Array;
  if (body instanceof URLSearchParams) {
    type = "application/x-www-form-urlencoded";
    bytes = new TextEncoder().encode(body.toString());
  } else {
    const response = new Response(body);
    if (body instanceof FormData) type = response.headers.get("content-type");
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  if (type !== null) headers.setDefault("content-type", type);
  if (body instanceof FormData) headers.setDefault("content-length", String(bytes.byteLength));
  return bytes;
}

/// reqwest's `make_referer`: the previous URL without credentials or fragment, never from https to http.
function refererFor(next: URL, previous: URL): string | undefined {
  if (next.protocol === "http:" && previous.protocol === "https:") return undefined;
  const referer = new URL(previous.href);
  referer.username = "";
  referer.password = "";
  return referer.href;
}

/// URL credentials become `authorization: Basic …` when decoding succeeds and no authorization header exists.
/// Invalid percent-encoded credentials remain in the URL.
/// Successful encoding removes credentials from the URL, so same-origin redirects retain the header.
/// The generated authorization header goes first, matching reqwest's order.
function credentials(url: URL, headers: HeaderList): void {
  if (url.username === "" && url.password === "") return;
  let basic: string;
  try {
    basic = `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")}`;
  } catch {
    return;
  }
  const own = headers.pairs.filter(([name]) => name === "authorization");
  headers.pairs = [...(own.length > 0 ? own : [["authorization", basic] as [string, string]]), ...headers.pairs.filter(([name]) => name !== "authorization")];
  url.username = "";
  url.password = "";
}

function checkedUrl(url: string | URL): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new BadScheme(parsed.href);
  parsed.hash = "";
  return parsed;
}

/// Response bodies nobody read before dropping the response: their connection closes, as hyper's does.
/// The registry holds only a weak reference: a held value that reached its response would keep both forever.
const unread = new FinalizationRegistry<WeakRef<http.IncomingMessage>>((ref) => {
  const incoming = ref.deref();
  if (incoming !== undefined && !incoming.complete) incoming.destroy();
});

/// A WHATWG response over `incoming`: every header as received, the body streamed undecoded. A status outside
/// 200 to 599 (which `Response` refuses) is kept as the response's `status`.
function toResponse(url: URL, method: string, incoming: http.IncomingMessage): Response {
  const status = incoming.statusCode ?? 0;
  const headers = new Headers();
  const raw = incoming.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) headers.append(raw[i] ?? "", raw[i + 1] ?? "");
  const bodiless = method === "HEAD" || method === "CONNECT" || status === 204 || status === 304 || status < 200;
  const body = bodiless ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);
  if (bodiless) incoming.resume();
  const inRange = status === 101 || (status >= 200 && status <= 599);
  const response = new Response(body, { status: inRange ? status : 200, statusText: incoming.statusMessage ?? "", headers });
  if (!inRange) Object.defineProperties(response, { status: { value: status }, ok: { value: false } });
  Object.defineProperty(response, "url", { value: url.href });
  if (body !== null) unread.register(response, new WeakRef(incoming));
  return response;
}

/// The client for bundled services and external hosts, matching `reqwest::Client`.
/// The no-argument and positional forms use `User-Agent: omegastar-zero/<version>`.
/// They allow 10 seconds to connect and 60 seconds for the full request.
/// The options form accepts the Rust client's corresponding settings.
/// Failures reject like `fetch`; timeouts and aborts use the signal's reason.
/// Wrap failures with `OmzError.upstream(service, error)`.
export class HttpClient {
  readonly #defaults: HeaderList;
  readonly #timeoutMs: number | undefined;
  readonly #redirect: RedirectPolicy;
  readonly #referer: boolean;
  readonly #connect: ConnectOptions;
  readonly #proxies: Proxies | undefined;
  readonly #agents = new Map<string, http.Agent>();

  constructor(options?: HttpClientOptions);
  constructor(userAgent?: string, connectTimeoutMs?: number);
  constructor(first?: HttpClientOptions | string, connectTimeoutMs?: number) {
    const options: HttpClientOptions =
      typeof first === "object" && first !== null
        ? first
        : { userAgent: first ?? USER_AGENT, connectTimeoutMs: connectTimeoutMs ?? CONNECT_TIMEOUT_MS, timeoutMs: REQUEST_TIMEOUT_MS };
    const defaults = new HeaderList(options.defaultAccept === false ? [] : [["accept", "*/*"]]);
    if (options.userAgent !== undefined && options.userAgent !== null) defaults.pairs.push(...headerPairs({ "user-agent": options.userAgent }));
    for (const [name, value] of headerPairs(options.defaultHeaders)) defaults.set(name, value);
    this.#defaults = defaults;
    this.#timeoutMs = options.timeoutMs;
    this.#redirect = options.redirect ?? "follow10";
    this.#referer = options.referer ?? true;
    this.#proxies = options.noProxy === true ? undefined : new Proxies();
    this.#connect = {
      connectTimeoutMs: options.connectTimeoutMs,
      ca: options.ca === undefined ? undefined : Array.isArray(options.ca) ? options.ca : [options.ca],
      pinned: options.pinned,
      acceptInvalidCerts: options.acceptInvalidCerts,
      poolMaxIdlePerHost: options.poolMaxIdlePerHost,
      lookup: options.lookup,
    };
  }

  /// Closes the pooled connections; requests after this open new ones.
  close(): void {
    for (const agent of this.#agents.values()) agent.destroy();
    this.#agents.clear();
  }

  async fetch(url: string | URL, init: HttpInit = {}): Promise<Response> {
    const timeoutMs = init.timeoutMs ?? this.#timeoutMs;
    const signals = [init.signal ?? undefined, timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)];
    const present = signals.filter((s): s is AbortSignal => s !== undefined);
    const signal = present.length <= 1 ? present[0] : AbortSignal.any(present);
    try {
      return await this.#follow(checkedUrl(url), init, signal);
    } catch (error) {
      throw markHttpError(error);
    }
  }

  async #follow(first: URL, init: HttpInit, signal: AbortSignal | undefined): Promise<Response> {
    let target = first;
    let method = init.method ?? "GET";
    const headers = new HeaderList(headerPairs(init.headers));
    credentials(target, headers);
    let body = await prepare(init.body, headers);
    for (const [name, value] of this.#defaults.pairs) headers.setDefault(name, value);
    // hyper sends no body, and no framing, for a GET, HEAD or CONNECT whose stream has no length.
    if (body instanceof ReadableStream && !headers.has("content-length") && ["GET", "HEAD", "CONNECT"].includes(method)) {
      void body.cancel().catch(() => undefined);
      body = undefined;
    }
    const policy = init.redirect === "manual" ? "none" : this.#redirect;
    const limit = policy === "follow10" ? MAX_REDIRECTS : policy === "none" ? 0 : policy;
    for (let hops = 0; ; hops += 1) {
      const response = await this.#send(target, method, headers, body, signal);
      if (hops > 0) Object.defineProperty(response, "redirected", { value: true });
      const location = response.headers.get("location");
      if (policy === "none" || !REDIRECTS.has(response.status) || location === null || !URL.canParse(location, target.href)) {
        return response;
      }
      // A stream cannot be sent twice; reqwest stops and answers the redirect itself.
      if (body instanceof ReadableStream && (response.status === 307 || response.status === 308)) return response;
      await response.body?.cancel();
      const next = new URL(location, target);
      if (init.redirect === "error") throw new TypeError("unexpected redirect");
      if (hops >= limit) throw new RedirectError(target.href);
      if (next.protocol !== "http:" && next.protocol !== "https:") throw new BadScheme(next.href);
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        if (method !== "HEAD") method = "GET";
        body = undefined;
        for (const name of PAYLOAD) headers.delete(name);
      }
      if (next.host !== target.host || next.protocol !== target.protocol) for (const name of SENSITIVE) headers.delete(name);
      const referer = this.#referer ? refererFor(next, target) : undefined;
      if (referer !== undefined) headers.set("referer", referer);
      next.hash = "";
      target = next;
    }
  }

  /// Returns the connection pool for the target scheme and proxy.
  #agent(target: URL): http.Agent {
    const proxy = this.#proxies?.intercept(target);
    if (proxy !== undefined && !/^https?:/i.test(proxy)) {
      throw new ProxyTunnelError(`${proxy.split(":")[0] ?? ""} proxies are not supported`);
    }
    const key = `${target.protocol}${proxy ?? ""}`;
    let agent = this.#agents.get(key);
    if (agent === undefined) {
      const options = { ...this.#connect, proxy };
      agent = target.protocol === "https:" ? new SecureAgent(options) : new PlainAgent(options);
      this.#agents.set(key, agent);
    }
    return agent;
  }

  /// One exchange. It resolves once the head arrived; the body streams after, and `signal` aborts it too.
  #send(target: URL, method: string, headers: HeaderList, body: Body, signal: AbortSignal | undefined): Promise<Response> {
    const agent = this.#agent(target);
    const path = `${target.pathname}${target.search || (target.href.endsWith("?") ? "?" : "")}`;
    // The head as hyper wrote it: the request's headers, then `host` (unless set), then a known body size.
    const pairs = [...headers.pairs];
    if (!headers.has("host")) pairs.push(["host", target.host]);
    // A body of known size says so, whatever the method (node frames only the methods it expects a body for).
    const sized = body instanceof Uint8Array && body.byteLength > 0 && !headers.has("content-length");
    if (sized) pairs.push(["content-length", String(body.byteLength)]);
    // An empty body goes with no framing at all.
    const unframed = (body === undefined || (body instanceof Uint8Array && body.byteLength === 0)) && !headers.has("content-length") && !headers.has("transfer-encoding");
    const grouped = new Map<string, string[]>();
    for (const [name, value] of pairs) grouped.set(name, [...(grouped.get(name) ?? []), value]);
    // The URL's credentials are in the headers already (or were not sent, as reqwest did not).
    const bare = new URL(target.href);
    bare.username = "";
    bare.password = "";
    // Attempts whose bytes went to a connection, and whether one was sent again after its bytes went out.
    let written = 0;
    let resentAfterWrite = false;
    let settled = false;
    // Request and socket listeners outlive the exchange, so they reach the promise only until it settles: a settled
    // promise holds its Response.
    let pending: PromiseWithResolvers<Response> | undefined = Promise.withResolvers<Response>();
    const exchange = pending.promise;
    const fail = (reason: unknown): void => {
      if (settled) return;
      settled = true;
      if (written > 1 && typeof reason === "object" && reason !== null) RESENT.add(reason);
      pending?.reject(reason);
      pending = undefined;
    };
    const attempt = (): void => {
      if (signal?.aborted === true) {
        fail(signal.reason);
        return;
      }
      const options: https.RequestOptions & { [SIGNAL]?: AbortSignal | undefined } = {
        method,
        path: method === "CONNECT" ? `${target.hostname}:${target.port || (target.protocol === "https:" ? 443 : 80)}` : path,
        agent,
        maxHeaderSize: MAX_HEADER_BYTES,
        [SIGNAL]: signal,
      };
      const request = (target.protocol === "https:" ? https : http).request(bare, options);
      // As given: node uppercases every method, reqwest sent extension methods as they were written.
      if (request.method !== method) request.method = method;
      // Node's own `Host` (which its proxy support reads) makes way for the one in its place among the others.
      request.removeHeader("host");
      for (const [name, values] of grouped) request.setHeader(name, values.length === 1 ? (values[0] ?? "") : values);
      if (!grouped.has("connection")) request.removeHeader("connection");
      if (unframed) {
        request.removeHeader("content-length");
        request.removeHeader("transfer-encoding");
      }
      let incoming: http.IncomingMessage | undefined;
      const onAbort = (): void => {
        const reason: unknown = signal?.reason;
        const error = reason instanceof Error ? reason : new Error(String(reason));
        incoming?.destroy(error);
        request.destroy(error);
        fail(reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const release = (): void => signal?.removeEventListener("abort", onAbort);
      // Tracks whether an attempt wrote request bytes or yielded to a retry.
      let wrote = false;
      let over = false;
      const write = (): void => {
        if (over || settled || request.destroyed) return;
        wrote = true;
        written += 1;
        if (body instanceof ReadableStream) Readable.fromWeb(body as never).pipe(request);
        else request.end(body === undefined || body.byteLength === 0 ? undefined : body);
      };
      const again = (): void => {
        over = true;
        release();
        request.destroy();
        attempt();
      };
      request.on("socket", (socket: Duplex) => {
        if (!request.reusedSocket) {
          write();
          return;
        }
        // Two event-loop turns allow the client to read a close already delivered to the pooled connection.
        // One turn can miss a FIN. A closed connection receives no request bytes.
        setImmediate(() =>
          setImmediate(() => {
            if (over || settled) return;
            if (socket.destroyed || socket.readableEnded || !socket.writable) again();
            else write();
          }),
        );
      });
      request.on("error", (error: NodeJS.ErrnoException) => {
        if (over) return;
        release();
        if (settled) return;
        // A pooled connection closed before the write receives no request bytes.
        if (request.reusedSocket && !wrote) {
          again();
          return;
        }
        // One reset under the request after it went out: once more, only where sending it twice is harmless.
        const stale = request.reusedSocket && (error.code === "ECONNRESET" || error.code === "EPIPE");
        if (stale && !resentAfterWrite && incoming === undefined && !(body instanceof ReadableStream) && IDEMPOTENT.has(method)) {
          resentAfterWrite = true;
          again();
          return;
        }
        fail(error);
      });
      const answer = (message: http.IncomingMessage): void => {
        incoming = message;
        message.once("close", release);
        pending?.resolve(toResponse(target, method, message));
        pending = undefined;
      };
      request.on("response", answer);
      request.on("connect", (message: http.IncomingMessage, socket: Duplex) => {
        socket.destroy();
        answer(message);
      });
    };
    try {
      attempt();
    } catch (error) {
      fail(error);
    }
    return exchange;
  }
}
