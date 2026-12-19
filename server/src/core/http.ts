//! The client for calls to bundled services and the outside world (`reqwest::Client` 0.13.5 in Rust). It sends
//! the headers reqwest sent and nothing more: the request's own headers (names lower-case, in the order given),
//! then `accept: */*` and the configured `user-agent` unless the request set them, a `referer` after a redirect,
//! `host`, and `content-length` or `transfer-encoding` as hyper framed the body. No `accept-encoding` (the Rust
//! build had no decompression, so bodies arrive as sent) and no `connection` header. Connections are pooled per
//! origin and speak HTTP/1.1; the Rust client negotiated HTTP/2 with servers that offered it over TLS.

import type { LookupFunction } from "node:net";

import { USER_AGENT } from "./version.ts";
import { MultipartForm } from "./http-multipart.ts";
import { percentDecode, Proxies } from "./http-proxy.ts";
import { type HeaderGroups, type SendBody, Transport } from "./http-transport.ts";

export { type Intercept, NoProxy, parseProxy, Proxies } from "./http-proxy.ts";
export { ConnectTimeout, PinMismatch, POOL_IDLE_TIMEOUT_MS, ProxyTunnelError } from "./http-transport.ts";
export { genBoundary, MimeError, MultipartForm, MultipartPart, type PercentEncoding } from "./http-multipart.ts";

/// Default total time of one request of the core client, as its `timeout(60s)`.
export const REQUEST_TIMEOUT_MS = 60_000;
/// Time the core client gives a connection to open, as its `connect_timeout(10s)`.
export const CONNECT_TIMEOUT_MS = 10_000;

/// A request body: what `fetch` takes, or a [`MultipartForm`] (`RequestBuilder::multipart`).
export type HttpBody = NonNullable<RequestInit["body"]> | MultipartForm | null;

export interface HttpInit extends Omit<RequestInit, "body"> {
  /// The body. A string, bytes or `Blob` goes as is with no Content-Type (`RequestBuilder::body`); a
  /// `URLSearchParams` adds `content-type: application/x-www-form-urlencoded` unless set (`form`); a
  /// `MultipartForm` or `FormData` adds its Content-Type and Content-Length (`multipart`); a `ReadableStream`
  /// is sent chunked unless the request sets Content-Length.
  body?: HttpBody;
  /// Total time for this request in milliseconds (`RequestBuilder::timeout`); the client's when unset.
  timeoutMs?: number;
}

/// Most redirects one request follows, as reqwest's `redirect::Policy::default()`.
export const MAX_REDIRECTS = 10;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/// Headers reqwest drops when a redirect leaves the host, port or scheme.
const SENSITIVE = ["authorization", "cookie", "cookie2", "proxy-authorization", "www-authenticate"];
/// Headers tower-http drops when a redirect turns the request into a GET without a body.
const PAYLOAD = ["content-type", "content-length", "content-encoding", "transfer-encoding"];

/// More redirects than the policy allows, as reqwest's `error following redirect for url (…)`.
export class RedirectError extends Error {
  constructor(url: string) {
    super(`error following redirect for url (${url})`, { cause: new Error("too many redirects") });
    this.name = "RedirectError";
  }
}

/// A URL whose scheme is not `http` or `https`, as reqwest's builder error.
export class BadScheme extends Error {
  constructor(url: string) {
    super(`builder error for url (${url})`, { cause: new Error("URL scheme is not allowed") });
    this.name = "BadScheme";
  }
}

/// Which redirects to follow: up to 10 (`Policy::default()`), none (`Policy::none()`), or up to `n`
/// (`Policy::limited(n)`).
export type RedirectPolicy = "follow10" | "none" | number;

/// The `reqwest::ClientBuilder` settings the Rust code used. Anything unset is reqwest's default: no
/// User-Agent, no timeouts, 10 redirects with a Referer, the platform's trusted roots.
export interface HttpClientOptions {
  /// `user_agent`; `null` or unset sends no User-Agent header.
  userAgent?: string | null;
  /// `timeout`: total time of each request, body included.
  timeoutMs?: number;
  /// `connect_timeout`: name resolution, TCP and TLS together.
  connectTimeoutMs?: number;
  /// `redirect`.
  redirect?: RedirectPolicy;
  /// `referer`: send a Referer when following a redirect (on by default).
  referer?: boolean;
  /// `add_root_certificate`: more trusted roots, PEM text or DER bytes.
  ca?: string | Buffer | (string | Buffer)[];
  /// A TLS configuration that accepts exactly the leaf certificate with this SHA-256 (lower-case hex), whatever
  /// its name or issuer, as the pinned clients of the profile and setup crates.
  pinned?: string;
  /// `danger_accept_invalid_certs`.
  acceptInvalidCerts?: boolean;
  /// `default_headers`: sent after `accept` and `user-agent` unless the request sets the same name.
  defaultHeaders?: Record<string, string> | [string, string][];
  /// `pool_max_idle_per_host`; 0 closes each connection after its exchange.
  poolMaxIdlePerHost?: number;
  /// `no_proxy`: ignore the proxy environment variables.
  noProxy?: boolean;
  /// Name resolution for new connections, as `net.connect`'s `lookup` (`resolve_to_addrs` and `dns_resolver`).
  lookup?: LookupFunction;
}

const NORMALIZED = new Set(["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"]);

/// `fetch`'s method normalization: the standard methods upper-cased, others as given.
function normalizeMethod(method: string | undefined): string {
  if (method === undefined) return "GET";
  const upper = method.toUpperCase();
  return NORMALIZED.has(upper) ? upper : method;
}

function append(groups: HeaderGroups, name: string, value: string): void {
  const key = name.toLowerCase();
  const values = groups.get(key);
  if (values === undefined) groups.set(key, [value]);
  else values.push(value);
}

/// The request's headers as `http::HeaderMap` holds them: lower-case names in the order first given, each with
/// its values. A `Headers` object iterates sorted and joined, so pass a record or pairs to keep the order.
function groupsOf(init: RequestInit["headers"]): HeaderGroups {
  const groups: HeaderGroups = new Map();
  if (init === undefined) return groups;
  if (init instanceof Headers) {
    init.forEach((value, name) => append(groups, name, value));
  } else if (Array.isArray(init) || Symbol.iterator in Object(init)) {
    for (const pair of init as Iterable<[string, string]>) {
      const [name, value] = pair;
      append(groups, name, value);
    }
  } else {
    for (const [name, value] of Object.entries(init as Record<string, string>)) append(groups, name, value);
  }
  return groups;
}

/// `HeaderMap::remove`: the entry goes and the last entry takes its place (`swap_remove`), as reqwest's header
/// map reorders on removal.
function remove(groups: HeaderGroups, name: string): void {
  if (!groups.has(name)) return;
  const entries = [...groups];
  const index = entries.findIndex(([key]) => key === name);
  const last = entries.pop();
  if (last !== undefined && index < entries.length) entries[index] = last;
  groups.clear();
  for (const [key, values] of entries) groups.set(key, values);
}

function copyGroups(groups: HeaderGroups): HeaderGroups {
  return new Map([...groups].map(([name, values]) => [name, [...values]]));
}

/// A body ready to send, whether it can be sent again after a 307 or 308, and the headers its builder method
/// added: `append` as `RequestBuilder::header`, `default` only when the name is not set yet.
interface Prepared {
  body: SendBody;
  reusable: boolean;
  headers: [mode: "append" | "default", name: string, value: string][];
}

const ENCODER = new TextEncoder();

async function prepare(body: HttpBody | undefined): Promise<Prepared> {
  if (body === null || body === undefined) return { body: { kind: "none" }, reusable: true, headers: [] };
  if (typeof body === "string") return bytes(ENCODER.encode(body));
  if (body instanceof URLSearchParams) {
    const prepared = bytes(ENCODER.encode(body.toString()));
    prepared.headers.push(["default", "content-type", "application/x-www-form-urlencoded"]);
    return prepared;
  }
  if (body instanceof FormData) return multipart(await MultipartForm.fromFormData(body));
  if (body instanceof MultipartForm) return multipart(body);
  if (body instanceof ReadableStream) return { body: { kind: "stream", stream: body }, reusable: false, headers: [] };
  if (body instanceof Blob) return bytes(new Uint8Array(await body.arrayBuffer()));
  if (body instanceof ArrayBuffer || body instanceof SharedArrayBuffer) return bytes(new Uint8Array(body));
  if (ArrayBuffer.isView(body)) return bytes(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  throw new TypeError("unsupported request body");
}

function bytes(data: Uint8Array): Prepared {
  return { body: data.byteLength === 0 ? { kind: "none" } : { kind: "bytes", data }, reusable: true, headers: [] };
}

/// `RequestBuilder::multipart`: Content-Type and Content-Length headers, and a body that is a stream in reqwest
/// (so a 307 or 308 is not followed) unless the form is empty.
function multipart(form: MultipartForm): Prepared {
  const data = form.bytes();
  return {
    body: data.byteLength === 0 ? { kind: "none" } : { kind: "bytes", data },
    reusable: form.isEmpty(),
    headers: [
      ["append", "content-type", form.contentType()],
      ["append", "content-length", String(data.byteLength)],
    ],
  };
}

function effectivePort(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "");
}

function crossOrigin(from: URL, to: URL): boolean {
  return from.hostname !== to.hostname || from.protocol !== to.protocol || effectivePort(from) !== effectivePort(to);
}

/// reqwest's `make_referer`: the previous URL without credentials or fragment, never from https to http.
function refererFor(next: URL, previous: URL): string | undefined {
  if (next.protocol === "http:" && previous.protocol === "https:") return undefined;
  const referer = new URL(previous.href);
  referer.username = "";
  referer.password = "";
  referer.hash = "";
  return referer.href;
}

/// `extract_authority`: a URL's user and password become an `authorization: Basic …` header and leave the URL.
function credentials(url: URL): HeaderGroups {
  const groups: HeaderGroups = new Map();
  if (url.username === "" && url.password === "") return groups;
  const user = percentDecode(url.username, true);
  const password = url.password === "" ? undefined : percentDecode(url.password, true);
  if (user === undefined || (url.password !== "" && password === undefined)) return groups;
  url.username = "";
  url.password = "";
  groups.set("authorization", [`Basic ${Buffer.from(`${user}:${password ?? ""}`).toString("base64")}`]);
  return groups;
}

function checkedUrl(url: string | URL): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new BadScheme(parsed.href);
  parsed.hash = "";
  return parsed;
}

/// The client for calls to bundled services and the outside world (`reqwest::Client`). `new HttpClient()` and
/// the positional form are the core client: `User-Agent: omegastar-zero/<version>`, 10 s to connect, 60 s in
/// total. `new HttpClient({ … })` builds any other client the Rust code built. Failures reject as `fetch` does;
/// wrap them with `OmzError.upstream(service, error)`.
export class HttpClient {
  readonly #defaults: HeaderGroups;
  readonly #timeoutMs: number | undefined;
  readonly #redirect: RedirectPolicy;
  readonly #referer: boolean;
  readonly #transport: Transport;
  readonly #proxies: Proxies | undefined;

  constructor(options?: HttpClientOptions);
  constructor(userAgent?: string, connectTimeoutMs?: number);
  constructor(first?: HttpClientOptions | string, connectTimeoutMs?: number) {
    const options: HttpClientOptions =
      typeof first === "object" && first !== null
        ? first
        : {
            userAgent: first ?? USER_AGENT,
            connectTimeoutMs: connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
            timeoutMs: REQUEST_TIMEOUT_MS,
          };
    const defaults: HeaderGroups = new Map([["accept", ["*/*"]]]);
    if (options.userAgent !== undefined && options.userAgent !== null) defaults.set("user-agent", [options.userAgent]);
    const extra = options.defaultHeaders;
    for (const [name, value] of Array.isArray(extra) ? extra : Object.entries(extra ?? {})) {
      defaults.set(name.toLowerCase(), [value]);
    }
    this.#defaults = defaults;
    this.#timeoutMs = options.timeoutMs;
    this.#redirect = options.redirect ?? "follow10";
    this.#referer = options.referer ?? true;
    const ca = options.ca === undefined ? undefined : Array.isArray(options.ca) ? options.ca : [options.ca];
    this.#proxies = options.noProxy === true ? undefined : new Proxies();
    this.#transport = new Transport({
      connectTimeoutMs: options.connectTimeoutMs,
      ca,
      pinned: options.pinned,
      acceptInvalidCerts: options.acceptInvalidCerts,
      poolMaxIdlePerHost: options.poolMaxIdlePerHost,
      lookup: options.lookup,
      userAgent: defaults.get("user-agent")?.[0],
    });
  }

  /// Closes the pooled connections; requests after this open new ones.
  close(): void {
    this.#transport.close();
  }

  async fetch(url: string | URL, init: HttpInit = {}): Promise<Response> {
    const timeoutMs = init.timeoutMs ?? this.#timeoutMs;
    const signals: AbortSignal[] = [];
    if (init.signal) signals.push(init.signal);
    if (timeoutMs !== undefined) signals.push(AbortSignal.timeout(timeoutMs));
    const signal = signals.length === 1 ? (signals[0] as AbortSignal) : AbortSignal.any(signals);
    let target = checkedUrl(url);
    let method = normalizeMethod(init.method);
    const prepared = await prepare(init.body);
    // Credentials in the URL first, as `RequestBuilder::new` turns them into Basic auth; then the request's
    // headers, what its body added, and the client's defaults for names still unset.
    const headers = credentials(target);
    for (const [name, values] of groupsOf(init.headers)) for (const value of values) append(headers, name, value);
    for (const [mode, name, value] of prepared.headers) {
      if (mode === "append") append(headers, name, value);
      else if (!headers.has(name)) headers.set(name, [value]);
    }
    for (const [name, values] of this.#defaults) if (!headers.has(name)) headers.set(name, [...values]);
    // `proxy_auth`: an http destination asks its proxy directly, so the proxy's credentials go in the request.
    const first = this.#proxies?.intercept(target);
    if (target.protocol === "http:" && first?.basicAuth !== undefined && !headers.has("proxy-authorization")) {
      headers.set("proxy-authorization", [first.basicAuth]);
    }
    const policy = init.redirect === "manual" ? "none" : this.#redirect;
    let body = prepared.body;
    let reusable = prepared.reusable;
    const visited: URL[] = [];
    for (;;) {
      // As tower-http's FollowRedirect and reqwest's policy: every hop starts from the request's headers.
      const hop = copyGroups(headers);
      const previous = visited.at(-1);
      if (previous !== undefined) {
        if (crossOrigin(previous, target)) for (const name of SENSITIVE) remove(hop, name);
        const referer = this.#referer ? refererFor(target, previous) : undefined;
        if (referer !== undefined) hop.set("referer", [referer]);
      }
      const proxy = this.#proxies?.intercept(target);
      const response = await this.#transport.send(target, method, hop, body, signal, proxy);
      if (visited.length > 0) Object.defineProperty(response, "redirected", { value: true });
      if (policy === "none" || !REDIRECTS.has(response.status)) return response;
      if (response.status === 301 || response.status === 302) {
        if (method === "POST") {
          method = "GET";
          body = { kind: "none" };
          reusable = true;
          for (const name of PAYLOAD) remove(headers, name);
        }
      } else if (response.status === 303) {
        if (method !== "HEAD") method = "GET";
        body = { kind: "none" };
        reusable = true;
        for (const name of PAYLOAD) remove(headers, name);
      }
      // A streamed body cannot be sent twice; reqwest stops and answers the redirect itself.
      if (!reusable) return response;
      const location = response.headers.get("location");
      let next: URL;
      try {
        if (location === null) return response;
        next = new URL(location, target);
      } catch {
        return response;
      }
      if (init.redirect === "error") {
        await response.body?.cancel();
        throw new TypeError("unexpected redirect");
      }
      visited.push(target);
      if (visited.length > (policy === "follow10" ? MAX_REDIRECTS : policy)) {
        await response.body?.cancel();
        throw new RedirectError(target.href);
      }
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        await response.body?.cancel();
        throw new BadScheme(next.href);
      }
      await response.body?.cancel();
      next.hash = "";
      target = next;
    }
  }
}
