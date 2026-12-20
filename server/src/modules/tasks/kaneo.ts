// Kaneo 2.53 serves the task engine's HTTP API under `<engine>/api`.
// Each person's calls use their own API key.
// The system account's session is reserved for administration of people, keys, roles, and webhooks.

import { AsyncLocalStorage } from "node:async_hooks";
import { STATUS_CODES } from "node:http";

import { HttpClient, jsonText, OmzError, readValue, sortKeys } from "../../core/index.ts";

/** The response header Kaneo's sign-in puts the session token in. */
const AUTH_TOKEN_HEADER = "set-auth-token";
const TIMEOUT_MS = 30_000;
const HINT = "tasks.admin_status shows how the task engine is doing.";

/** The signal of the request whose handler is running, if any (see `whileConnected`). */
const REQUEST = new AsyncLocalStorage<AbortSignal>();

/**
 * Runs `work` so every engine call stops when `signal` aborts.
 * Axum drops a handler's future and its pending engine requests when the client disconnects.
 * Hono keeps handlers running, so they use the request's signal. Rust-spawned work runs outside handlers.
 */
export function whileConnected<T>(signal: AbortSignal, work: () => T): T {
  return REQUEST.run(signal, work);
}

/** An HTTP method, as `axum::http::Method` displays it. */
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** One request to the engine. */
export class Call {
  method: Method;
  path: string[];
  /** The query string pairs (`query` in Rust). */
  pairList: [string, string][];
  /** The JSON body; `undefined` when the call has none (`None`), so a JSON `null` body stays one. */
  body: unknown;
  /** What a 404 says was not found (`what` in Rust). */
  notFound: string;

  private constructor(method: Method, path: readonly string[]) {
    this.method = method;
    this.path = [...path];
    this.pairList = [];
    this.body = undefined;
    this.notFound = "task item";
  }

  static get(path: readonly string[]): Call {
    return new Call("GET", path);
  }

  static delete(path: readonly string[]): Call {
    return new Call("DELETE", path);
  }

  static post(path: readonly string[], body: unknown): Call {
    return new Call("POST", path).withBody(body);
  }

  static put(path: readonly string[], body: unknown): Call {
    return new Call("PUT", path).withBody(body);
  }

  static patch(path: readonly string[], body: unknown): Call {
    return new Call("PATCH", path).withBody(body);
  }

  private withBody(body: unknown): Call {
    this.body = body;
    return this;
  }

  query(key: string, value: string): Call {
    this.pairList.push([key, value]);
    return this;
  }

  /** What a 404 says was not found. */
  what(what: string): Call {
    this.notFound = what;
    return this;
  }

  /** `METHOD path body`, for tests. */
  line(): string {
    const body = this.body === undefined ? "" : valueText(this.body);
    return `${this.method} ${this.path.join("/")} ${body}`;
  }

  /** The query string pairs, for tests, as Rust's `{:?}` of `Vec<(String, String)>` prints them. */
  pairs(): string {
    return `[${this.pairList.map(([key, value]) => `(${debugStr(key)}, ${debugStr(value)})`).join(", ")}]`;
  }
}

/** A client for one engine. */
export class Kaneo {
  readonly http: HttpClient;
  /** The engine URL with no query; its path segments are `segments`, which end in `api`. */
  private readonly base: URL;
  private readonly segments: string[];
  readonly origin: string;

  /**
   * `engine` is the engine's root URL; `origin` the browser origin it trusts, which it checks on every call.
   * `http` is the server's client (`state.http()`); tests pass a bare `new HttpClient({})`, as Rust's `Client::new()`.
   */
  constructor(http: HttpClient, engine: string, origin: string) {
    let api: URL;
    try {
      api = new URL(engine);
    } catch {
      throw badEngine(urlParseReason(engine));
    }
    const scheme = api.protocol.replace(/:$/, "");
    if (scheme !== "http" && scheme !== "https") {
      throw badEngine("it is not an http(s) URL");
    }
    api.search = "";
    const segments = api.pathname.slice(1).split("/");
    if (segments.length > 0 && segments[segments.length - 1] === "") {
      segments.pop();
    }
    segments.push("api");
    this.http = http;
    this.base = api;
    this.segments = segments;
    this.origin = trimEnd(origin, "/");
  }

  root(): string {
    const root = new URL(this.base.href);
    root.pathname = `/${this.segments.slice(0, -1).join("/")}`;
    return trimEnd(root.href, "/");
  }

  /** The URL of `path` under the API, each part percent-encoded as one path segment. */
  url(path: readonly string[]): string {
    const url = new URL(this.base.href);
    const parts = [...this.segments];
    for (const part of path) {
      if (part === "." || part === "..") continue;
      parts.push(encodeSegment(part));
    }
    url.pathname = `/${parts.join("/")}`;
    return url.href;
  }

  private async send(call: Call, bearer: string | null): Promise<Response> {
    let url = this.url(call.path);
    if (call.pairList.length > 0) {
      const query = new URLSearchParams(call.pairList).toString();
      const hash = url.indexOf("#");
      url = hash < 0 ? `${url}?${query}` : `${url.slice(0, hash)}?${query}${url.slice(hash)}`;
    }
    const headers: Record<string, string> = { origin: this.origin };
    let body: string | undefined;
    if (call.body !== undefined) {
      headers["content-type"] = "application/json";
      body = valueText(call.body);
    }
    if (bearer !== null) {
      headers.authorization = `Bearer ${bearer}`;
    }
    try {
      const signal = REQUEST.getStore();
      return await this.http.fetch(url, { method: call.method, headers, body, timeoutMs: TIMEOUT_MS, signal });
    } catch (error) {
      throw upstream(error);
    }
  }

  /** Sends `call` with `bearer`, an API key or a session token, and answers the JSON body. */
  async run(call: Call, bearer: string): Promise<unknown> {
    const response = await this.send(call, bearer);
    return answer(response, call.notFound);
  }

  /** Signs in with email and password and answers the session token. */
  async signIn(email: string, password: string): Promise<string> {
    const call = Call.post(["auth", "sign-in", "email"], { email, password });
    return this.sessionOf(call, null);
  }

  /** Makes an account with a password and answers its session token. */
  async signUp(name: string, email: string, password: string): Promise<string> {
    const call = Call.post(["auth", "sign-up", "email"], { name, email, password });
    return this.sessionOf(call, null);
  }

  /** A session as `user`, made by the admin session `admin`; it lasts an hour. */
  async impersonate(admin: string, user: string): Promise<string> {
    const call = Call.post(["auth", "admin", "impersonate-user"], { userId: user }).what("engine user");
    return this.sessionOf(call, admin);
  }

  private async sessionOf(call: Call, bearer: string | null): Promise<string> {
    const response = await this.send(call, bearer);
    const token = headerText(response.headers.get(AUTH_TOKEN_HEADER));
    await answer(response, call.notFound);
    if (token === null) {
      throw engineError("the task engine answered no session token");
    }
    return token;
  }

  /** Whether the engine answers its health check. */
  async healthy(): Promise<boolean> {
    try {
      const response = await this.send(Call.get(["health"]), null);
      await response.body?.cancel().catch(() => undefined);
      return response.status >= 200 && response.status < 300;
    } catch {
      return false;
    }
  }
}

/** The JSON of a 2xx answer, `null` for an empty one; an error for anything else. */
export async function answer(response: Response, what: string): Promise<unknown> {
  const status = response.status;
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw upstream(error);
  }
  let body: unknown;
  if (bytes.length === 0) {
    body = null;
  } else {
    try {
      // `serde_json::from_slice::<Value>`, else `String::from_utf8_lossy` (a leading BOM kept).
      body = readValue(bytes);
    } catch {
      body = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    }
  }
  if (status >= 200 && status < 300) {
    return body;
  }
  throw refused(status, body, what);
}

/** The engine's refusal as an OMZ error. */
export function refused(status: number, body: unknown, what: string): OmzError {
  const field =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>).message
      : undefined;
  const message = typeof field === "string" ? field : valueText(body);
  switch (status) {
    case 400:
    case 422:
      return OmzError.badRequest("tasks_rejected", message);
    case 401:
      return OmzError.domain(502, UNAUTHORIZED, `the task engine refused the credentials: ${message}`, HINT);
    case 403:
      return OmzError.domain(403, "tasks_forbidden", message, "Only project members and admins may do this.");
    case 404:
      return OmzError.notFound(what);
    case 409:
      return OmzError.conflict("tasks_conflict", message);
    case 429:
      return OmzError.domain(429, "tasks_rate_limited", message, "Wait a minute, then try again.");
    default:
      return engineError(`the task engine answered ${statusText(status)}: ${message}`);
  }
}

/** The code of `refused` for a 401: an API key or session the engine does not know. */
export const UNAUTHORIZED = "tasks_engine_unauthorized";

/** Whether `error` is the engine refusing credentials, which a new key or session fixes. */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof OmzError && error.kind === "domain" && error.code === UNAUTHORIZED;
}

export function engineError(message: string): OmzError {
  return OmzError.domain(502, "tasks_engine_error", message, HINT);
}

function badEngine(reason: string): OmzError {
  return OmzError.domain(503, "tasks_engine_url", `the task engine URL is not usable: ${reason}`, HINT);
}

function upstream(source: unknown): OmzError {
  return OmzError.upstream("tasks", source);
}

/** `url::ParseError`'s text for a URL `new URL` refused, which does not say why. */
function urlParseReason(engine: string): string {
  const text = engine.trim();
  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.exec(text);
  if (scheme === null) return "relative URL without a base";
  const rest = text.slice(scheme[0].length).replace(/^[/\\]*/, "");
  const authority = rest.split(/[/\\?#]/)[0] ?? "";
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  if (host === "") return "empty host";
  if (host.startsWith("[")) return "invalid IPv6 address";
  if (/:[^:]*$/.test(host) && !/:\d{0,5}$/.test(host)) return "invalid port number";
  const port = /:(\d+)$/.exec(host);
  if (port !== null && Number(port[1]) > 65535) return "invalid port number";
  if (/^[\d.]+$/.test(host.replace(/:\d*$/, ""))) return "invalid IPv4 address";
  return "invalid international domain name";
}

/** `HeaderValue::to_str`: visible ASCII and tabs only. */
function headerText(value: string | null): string | null {
  if (value === null) return null;
  return /^[\t\x20-\x7e]*$/.test(value) ? value : null;
}

function trimEnd(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) end -= 1;
  return text.slice(0, end);
}

/** The bytes `url` percent-encodes in a path segment of a special (http, https) URL. */
const SEGMENT_ENCODED = new Set([..." \"#<>?^`{}/%\\"].map((c) => c.charCodeAt(0)));

/** `PathSegmentsMut::extend` for one part: tabs and newlines dropped, the rest percent-encoded. */
function encodeSegment(part: string): string {
  const bytes = new TextEncoder().encode(part.replace(/[\t\n\r]/g, ""));
  let out = "";
  for (const byte of bytes) {
    if (byte < 0x20 || byte >= 0x7f || SEGMENT_ENCODED.has(byte)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    } else {
      out += String.fromCharCode(byte);
    }
  }
  return out;
}

/** `serde_json::Value::to_string`: compact, with object keys in order (no `preserve_order`). */
export function valueText(value: unknown): string {
  return jsonText(sortKeys(value)) ?? "null";
}

/** Rust's `{:?}` of a `str`. */
function debugStr(text: string): string {
  let out = '"';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '"') out += '\\"';
    else if (char === "\\") out += "\\\\";
    else if (char === "\n") out += "\\n";
    else if (char === "\r") out += "\\r";
    else if (char === "\t") out += "\\t";
    else if (char === "\0") out += "\\0";
    else if (code < 0x20 || code === 0x7f) out += `\\u{${code.toString(16)}}`;
    else out += char;
  }
  return `${out}"`;
}

/** `StatusCode`'s `Display`: `500 Internal Server Error`, `<unknown status code>` for a code without a phrase. */
export function statusText(status: number): string {
  return `${status} ${STATUS_CODES[status] ?? "<unknown status code>"}`;
}
