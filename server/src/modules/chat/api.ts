// Builds Zulip requests with the configured URL, host, and headers.
// Maps failures from a Zulip server that is not ready.

import { type AppState, compareUtf8, DRAIN_REASON, F64, formatF64, logger, MultipartForm, OmzError, settings, string } from "../../core/index.ts";
import type { Account } from "./storage.ts";

const log = logger("omz_chat");

const EXTERNAL_HOST_SETTING = "chat.external_host";
/** `LONG_POLL_TIMEOUT`: Zulip's event queue holds a GET /events for up to a minute. */
export const LONG_POLL_TIMEOUT_MS = 90_000;

/**
 * This map stores lower-case header names in first-added order and keeps each value's bytes.
 * A `Headers` object trims values. Pairs sent to core's client preserve the bytes and header-name order on the wire.
 */
export type HeaderMap = Map<string, string[]>;

/** `HeaderMap::insert`: the name's values replaced where it already stands, else added at the end. */
export function insertHeader(headers: HeaderMap, name: string, value: string): void {
  headers.set(name.toLowerCase(), [value]);
}

/** `HeaderMap::append`. */
export function appendHeader(headers: HeaderMap, name: string, value: string): void {
  const key = name.toLowerCase();
  const values = headers.get(key);
  if (values === undefined) headers.set(key, [value]);
  else values.push(value);
}

/** The first value of a header, as `HeaderMap::get`. */
export function headerOf(headers: HeaderMap, name: string): string | null {
  return headers.get(name.toLowerCase())?.[0] ?? null;
}

function pairsOf(headers: HeaderMap): [string, string][] {
  return [...headers].flatMap(([name, values]) => values.map((value): [string, string] => [name, value]));
}

/** An incoming request the proxy forwards to Zulip. */
export interface ProxyRequest {
  method: string;
  path: string;
  query: string | null;
  headers: Headers;
}

/** What a request to Zulip carries: bytes (`RequestBuilder::body(Bytes)`, form and JSON), a form, or a stream. */
type Payload = Uint8Array | string | URLSearchParams | MultipartForm | ReadableStream<Uint8Array> | null;

/** Methods whose streamed body hyper sends as no body at all when no Content-Length is set (`set_length`). */
const BODILESS_STREAM = new Set(["GET", "HEAD", "CONNECT"]);

/**
 * Core's client follows reqwest's default redirect policy.
 * Headers are fixed at construction. Add the body and query before calling [`RequestBuilder.send`].
 * The method rejects with the client's error. Map it with [`upstream`].
 */
export class RequestBuilder {
  private payload: Payload = null;
  /** Aborts the exchange as dropping the handler's future did when the client went away; see [`abortOn`]. */
  private cancel: AbortSignal | undefined;
  /** Ends a long poll at the server's drain, so a stop does not wait up to a minute for Zulip. */
  private drain: AbortSignal | undefined;

  constructor(
    private readonly state: AppState,
    readonly method: string,
    readonly url: URL,
    readonly headers: HeaderMap,
    /** `RequestBuilder::timeout`; the client's own (60 s) when unset. */
    readonly timeoutMs: number | undefined,
  ) {}

  /** `RequestBuilder::form`: `application/x-www-form-urlencoded` fields in the given order. */
  form(fields: Record<string, string> | Iterable<readonly [string, string]>): this {
    const pairs: [string, string][] =
      Symbol.iterator in Object(fields)
        ? Array.from(fields as Iterable<readonly [string, string]>, ([key, value]) => [key, value])
        : Object.entries(fields as Record<string, string>);
    // Core adds `content-type: application/x-www-form-urlencoded` unless one is set, as `form` did.
    this.payload = new URLSearchParams(pairs);
    return this;
  }

  /** `RequestBuilder::json`: the value as serde_json writes it, `content-type: application/json` unless set. */
  json(body: unknown): this {
    this.payload = toJson(body);
    if (!this.headers.has("content-type")) insertHeader(this.headers, "content-type", "application/json");
    return this;
  }

  /** `RequestBuilder::multipart`: core appends the form's Content-Type and Content-Length. */
  multipart(form: MultipartForm): this {
    this.payload = form;
    return this;
  }

  /** `RequestBuilder::body` with bytes (`reqwest::Body::from(bytes)`, which a redirect can send again). */
  body(body: Uint8Array | string | null): this {
    this.payload = body;
    return this;
  }

  /** `RequestBuilder::body(Body::wrap_stream(..))`: a streamed body, which a redirect cannot send again. */
  stream(body: ReadableStream<Uint8Array>): this {
    this.payload = body;
    return this;
  }

  /**
   * Ties the exchange to `signal`, the incoming request's (`c.req.raw.signal`), which aborts when the client
   * disconnects: axum dropped the handler's future then, and reqwest's request with it. The timeout still applies.
   */
  abortOn(signal: AbortSignal | undefined): this {
    this.cancel = signal;
    return this;
  }

  /** Aborts the exchange too once `signal` aborts, as the server's drain does for a long poll. */
  endOn(signal: AbortSignal): this {
    this.drain = signal;
    return this;
  }

  /** `RequestBuilder::query`: appends the pairs to the URL's query, form-encoded. */
  query(pairs: [string, string][]): this {
    const extra = new URLSearchParams(pairs).toString();
    if (extra !== "") {
      const current = this.url.search;
      this.url.search = current === "" ? `?${extra}` : `${current}&${extra}`;
    }
    return this;
  }

  /** Sends the request on core's client, which follows redirects as reqwest's default policy did. */
  send(): Promise<Response> {
    let body = this.payload;
    let redirect: "manual" | undefined;
    // hyper sends a GET, HEAD or CONNECT whose body is a stream of unknown length with no body and no framing
    // (core's client would frame it as chunked). The stream still cannot be sent again, so a redirect is answered
    // as it is, as reqwest did for 301, 302, 307 and 308. (reqwest followed a 303, which drops the body; this
    // returns it.)
    if (body instanceof ReadableStream && BODILESS_STREAM.has(this.method) && !this.headers.has("content-length")) {
      body = null;
      redirect = "manual";
    }
    return this.state.http().fetch(this.url, {
      method: this.method,
      headers: pairsOf(this.headers),
      body,
      signal: this.#signal(),
      ...(redirect === undefined ? {} : { redirect }),
      ...(this.timeoutMs === undefined ? {} : { timeoutMs: this.timeoutMs }),
    });
  }

  #signal(): AbortSignal | null {
    if (this.drain === undefined) return this.cancel ?? null;
    if (this.cancel === undefined) return this.drain;
    return AbortSignal.any([this.cancel, this.drain]);
  }
}

export async function authenticatedRequest(
  state: AppState,
  account: Account,
  method: string,
  path: string,
  query: string | null,
): Promise<RequestBuilder> {
  const host = await externalHost(state);
  const headers = proxyHeaders(new Headers(), host, account);
  return request(state, method, path, query, headers);
}

/** `host` is [`externalHost`], read here unless the caller started reading it already. */
export async function proxyRequest(
  state: AppState,
  account: Account,
  incoming: ProxyRequest,
  host: Promise<string> = externalHost(state),
): Promise<RequestBuilder> {
  const headers = proxyHeaders(incoming.headers, await host, account);
  return request(state, incoming.method, incoming.path, incoming.query, headers);
}

export async function unauthenticatedRequest(state: AppState, method: string, path: string): Promise<RequestBuilder> {
  const host = await externalHost(state);
  const headers = proxyHeaders(new Headers(), host, null);
  return request(state, method, path, null, headers);
}

/** The incoming headers without hop-by-hop headers, `Authorization` and `Cookie`; `Host` and the account's Basic auth set. */
export function proxyHeaders(incoming: Headers, host: string, account: Account | null): HeaderMap {
  const headers: HeaderMap = new Map();
  for (const [name, value] of incoming) {
    if (isHopHeader(name) || name === "authorization" || name === "cookie") continue;
    appendHeader(headers, name, value);
  }
  insertHeader(headers, "host", headerValue(host));
  if (account !== null) {
    const encoded = Buffer.from(`${account.deliveryEmail}:${account.apiKey}`, "utf8").toString("base64");
    insertHeader(headers, "authorization", `Basic ${encoded}`);
  }
  return headers;
}

/** The host browsers use for chat (`chat.external_host`), else the host and port of the Zulip URL. */
export async function externalHost(state: AppState): Promise<string> {
  const stored = await settings.get(state.db().pool(), EXTERNAL_HOST_SETTING, string());
  if (stored !== undefined) return stored;
  const url = zulipUrl(state);
  const host = url.hostname;
  if (host === "") throw missingHostError();
  return url.port === "" ? host : `${host}:${url.port}`;
}

export function zulipUrl(state: AppState): URL {
  const base = state.config().zulip.url;
  if (base === undefined || base === null) throw OmzError.notReady();
  try {
    return new URL(base);
  } catch (error) {
    throw invalidServiceUrl(error);
  }
}

export function endpointUrl(base: URL, path: string, query: string | null): URL {
  const root = base.href.replace(/\/+$/, "");
  const tail = path.replace(/^\/+/, "");
  let url: URL;
  try {
    url = new URL(`${root}/${tail}`);
  } catch (error) {
    throw invalidServiceUrl(error);
  }
  // `Url::set_query`: `None` drops the query, `Some(q)` replaces it (a leading `?` in `q` stays part of it).
  url.search = query === null ? "" : `?${query}`;
  return url;
}

function request(state: AppState, method: string, path: string, query: string | null, headers: HeaderMap): RequestBuilder {
  const base = zulipUrl(state);
  const url = endpointUrl(base, path, query);
  if (!isLongPoll(method, path)) return new RequestBuilder(state, method, url, headers, undefined);
  // The drain ends the poll as its timeout would. The app gets `chat_starting` and retries.
  return new RequestBuilder(state, method, url, headers, LONG_POLL_TIMEOUT_MS).endOn(state.draining());
}

export function isLongPoll(method: string, path: string): boolean {
  return method === "GET" && path.endsWith("/events");
}

/** `HeaderValue::from_str` (http 1.6): visible ASCII, spaces and tabs only. */
function headerValue(value: string): string {
  if (!/^[\t\x20-\x7e]*$/.test(value)) throw invalidHeader("InvalidHeaderValue");
  return value;
}

export function isHopHeader(name: string): boolean {
  switch (name) {
    case "connection":
    case "keep-alive":
    case "proxy-authenticate":
    case "proxy-authorization":
    case "te":
    case "trailer":
    case "transfer-encoding":
    case "upgrade":
      return true;
    default:
      return false;
  }
}

/** Seconds a client waits before retrying while Zulip starts. */
export const RETRY_SECONDS = 5;

/** Zulip does not answer yet, as right after a reboot. */
export function starting(): OmzError {
  return OmzError.domain(503, "chat_starting", "chat is starting", "Chat is still starting; retry in a few seconds.");
}

/**
 * A request to Zulip that got no answer.
 * Zulip is starting when it refused the connection or timed out.
 */
export function upstream(source: unknown): OmzError {
  const error = OmzError.upstream("chat", source);
  // Core answers 503 `service_starting` exactly when reqwest's `is_connect() || is_timeout()` held.
  if (error.status() === 503) {
    // An abort comes from the handler's own client going away. axum dropped the handler's future then, so v0.2.5
    // logged nothing and the answer reaches nobody.
    // The drain ends a long poll as its timeout would. That is no sign of a slow Zulip.
    if (!aborted(source) && !fromDrain(source)) {
      log.info("chat is not answering yet", { error: source instanceof Error ? source.message : String(source) });
    }
    return starting();
  }
  return error;
}

/** Whether the server's drain ended the request: [`DRAIN_REASON`] is the failure or in its causes. */
function fromDrain(source: unknown): boolean {
  for (let error = source, depth = 0; error !== undefined && error !== null && depth < 8; depth += 1) {
    if (error === DRAIN_REASON) return true;
    error = typeof error === "object" ? (error as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/** The request signal's reason (`AbortError`, "The connection was closed." in Bun), which a timeout (`TimeoutError`) is not. */
function aborted(source: unknown): boolean {
  return typeof source === "object" && source !== null && (source as { name?: unknown }).name === "AbortError";
}

/**
 * Fails with [`starting`] when Zulip's web server answers that its application is not up yet:
 * a 502, 503 or 504 that is not one of Zulip's own JSON answers.
 */
export function ensureUp(response: Response): Response {
  const json = (response.headers.get("content-type") ?? "").startsWith("application/json");
  const gateway = response.status >= 502 && response.status <= 504;
  if (gateway && !json) {
    void response.body?.cancel().catch(() => {});
    throw starting();
  }
  return response;
}

/** An axum `Json` answer: the serialized `text` with `Content-Type: application/json`. */
export function replyJson(serialized: string, status = 200): Response {
  return new Response(serialized, { status, headers: { "content-type": "application/json" } });
}

/** Adds `Retry-After` to every 503 the chat routes answer. */
export function retryAfter(response: Response): Response {
  if (response.status !== 503) return response;
  try {
    response.headers.set("retry-after", String(RETRY_SECONDS));
    return response;
  } catch {
    const copy = new Response(response.body, response);
    copy.headers.set("retry-after", String(RETRY_SECONDS));
    return copy;
  }
}

function invalidHeader(source: unknown): OmzError {
  log.error("invalid chat upstream header", { error: String(source) });
  return OmzError.domain(
    500,
    "chat_invalid_upstream_header",
    "chat proxy could not build an upstream header",
    "Check the chat service host setting.",
  );
}

function invalidServiceUrl(source: unknown): OmzError {
  log.error("invalid chat service URL", { error: source instanceof Error ? source.message : String(source) });
  return OmzError.domain(
    503,
    "chat_not_configured",
    "chat service URL is missing or invalid",
    "Configure the bundled chat service URL, then retry.",
  );
}

function missingHostError(): OmzError {
  return OmzError.domain(
    503,
    "chat_not_configured",
    "chat service URL does not contain a host",
    "Configure the bundled chat service URL, then retry.",
  );
}

// Chat routes pass these values through as `serde_json::Value`.
// Core's `parseJson` preserves serde's number kinds: exact integers and `F64` for fractions or exponents.
// `toJson` sorts keys by bytes, including numeric-looking keys that JavaScript objects would order as indices.

/** Orders strings by their UTF-8 bytes, as Rust orders `String` keys. */
export const compareKeys = compareUtf8;

/** `serde_json::to_string` of a `Value`: compact, keys sorted by bytes, numbers as serde_json prints them. */
export function toJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof F64) return formatF64(value.value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "null";
    const integer = Number.isInteger(value) && !Object.is(value, -0) && (value >= 0 ? value < 2 ** 64 : value >= -(2 ** 63));
    return integer ? BigInt(value).toString() : formatF64(value);
  }
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(toJson).join(",")}]`;
  if (typeof value === "object") {
    if (JSON.isRawJSON(value)) return JSON.stringify(value);
    const entries = Object.keys(value)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .toSorted(compareKeys)
      .map((key) => `${JSON.stringify(key)}:${toJson((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(",")}}`;
  }
  return "null";
}

