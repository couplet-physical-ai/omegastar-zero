// The proxy forwards requests to a service and exposes a JSON call endpoint.
// Callers need a live grant: read for GET and HEAD, write for other methods.
// It removes caller credentials and hop-by-hop headers, then injects the decrypted upstream secret.
// Bodies are buffered up to 32 MiB so a failed send can be retried once before any response.
// Responses stream back without hop-by-hop headers. Calls are logged, and writes also enter the audit log.
// OpenAPI operations are `connections.proxy_root`, `connections.proxy_path`, and `connections.proxy`.
//
// Client disconnects abort upstream sends, retries, redirects, and streamed responses.
// The handler then stops without warnings or call-log writes, and any open call-log transaction rolls back.

import type { Context } from "hono";

import {
  type Actor,
  actorOf,
  type AppState,
  audit,
  BadScheme,
  type HttpClient,
  isConnectOrTimeout,
  jsonBody,
  logger,
  newId,
  OmzError,
  type OmzEnv,
  pathParam,
  pathTuple,
  RedirectError,
  sortKeys,
  wasResent,
} from "../../core/index.ts";
import { hasAccess, requirePerson } from "./access.ts";
import { decryptSecret } from "./crypto.ts";
import { bodyTooLarge, invalidDatabaseValue, missingSecret, proxyFailed } from "./errors.ts";
import type { ConnectionRow } from "./rows.ts";
import { type AccessLevel, type AuthKind, ProxyCallInput } from "./types.ts";
import { invalidPath, isHeaderName, isMethod } from "./validation.ts";

const log = logger("omz_connections::proxy");

/// Largest request body the proxy forwards. It is held in memory so a failed send can be replayed.
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
/// Total time of one send, redirects and the streamed answer included (`RequestBuilder::timeout(30s)`).
export const UPSTREAM_TIMEOUT_MS = 30_000;

/// `http::HeaderMap`: lower-case names in the order first added, each with its values. Sent to core's client as
/// pairs, so a stored secret keeps every byte (a `Headers` object would trim its spaces).
export type HeaderMap = Map<string, string[]>;

/// A header map of the caller's headers, as hyper handed them to axum.
export function headerMap(headers: Headers): HeaderMap {
  const map: HeaderMap = new Map();
  for (const [name, value] of headers) {
    const values = map.get(name);
    if (values === undefined) map.set(name, [value]);
    else values.push(value);
  }
  return map;
}

function pairsOf(headers: HeaderMap): [string, string][] {
  return [...headers].flatMap(([name, values]) => values.map((value): [string, string] => [name, value]));
}

// Handlers

/// `connections.proxy_root`: any method on `/api/v1/connections/{slug}/proxy`.
export async function proxyRoot(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  return untilDisconnect(c, (signal) =>
    proxyCall({
      state,
      actor,
      slug,
      path: "",
      query: requestQuery(c.req.url),
      request: incoming(c),
      signal,
    }),
  );
}

/// `connections.proxy_path`: any method on `/api/v1/connections/{slug}/proxy/{*path}`.
export async function proxyPath(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  // `Path<(String, String)>` of `{slug}/proxy/{*path}`: core decodes the catch-all from the raw URL as axum did
  // (400 `Invalid URL: Invalid UTF-8 in `path`` for bytes that are not UTF-8).
  const [slug, path] = pathTuple(c, [
    ["slug", "string"],
    ["path", "string"],
  ]);
  return untilDisconnect(c, (signal) =>
    proxyCall({
      state,
      actor,
      slug,
      path,
      query: requestQuery(c.req.url),
      request: incoming(c),
      signal,
    }),
  );
}

/// `connections.proxy`: `POST /api/v1/connections/{slug}/proxy-call` with a [`ProxyCallInput`] body.
export async function proxyTool(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  const slug = pathParam(c, "slug");
  const input = await jsonBody(c, ProxyCallInput);
  if (!isMethod(input.method)) {
    log.debug("invalid proxy method", { error: "InvalidMethod" });
    throw OmzError.badRequest("invalid_method", "method is not a valid HTTP method");
  }
  const path = input.path.startsWith("/") ? input.path : `/${input.path}`;
  if (!validPath(path)) throw invalidPath();
  const pathAndQuery = input.query != null && input.query !== "" ? `${path}?${input.query}` : path;
  const uri = parsePathAndQuery(pathAndQuery);
  if (uri === null) {
    log.debug("invalid proxy URI", { error: "InvalidUri" });
    throw invalidPath();
  }
  const headers: HeaderMap = new Map();
  if (input.content_type != null) {
    if (!isHeaderValue(input.content_type)) {
      log.debug("invalid proxy content type", { error: "InvalidHeaderValue" });
      throw invalidPath();
    }
    headers.set("content-type", [input.content_type]);
  }
  const body = new Uint8Array(Buffer.from(input.body ?? "", "utf8"));
  return untilDisconnect(c, (signal) =>
    proxyCall({
      state,
      actor,
      slug,
      path,
      query: uri.query,
      request: { method: input.method, headers, body: () => Promise.resolve(body) },
      signal,
    }),
  );
}

// Client disconnect

/// The caller went away: hyper dropped the handler future at this point, so nothing after it ran.
export class ClientGone extends Error {
  constructor() {
    super("client disconnected");
    this.name = "ClientGone";
  }
}

/// Throws [`ClientGone`] once the caller has disconnected: the await this follows was where Rust's future ended.
function connected(signal: AbortSignal): void {
  if (signal.aborted) throw new ClientGone();
}

/// Whether the caller's signal (if any) has aborted.
function gone(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

/// Runs the call with the request's abort signal.
/// A disconnect cancels its result, matching a dropped Rust handler future.
async function untilDisconnect(c: Context<OmzEnv>, run: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
  const signal = c.req.raw.signal;
  try {
    return await run(signal);
  } catch (error) {
    if (error instanceof ClientGone || signal.aborted) return new Response(null, { status: 499 });
    throw error;
  }
}

// The call

/// The request to forward: its method, headers and a reader for its body (at most [`MAX_BODY_BYTES`]).
interface ProxyRequest {
  method: string;
  headers: HeaderMap;
  body: () => Promise<Uint8Array>;
}

interface ProxyInput {
  state: AppState;
  actor: Actor;
  slug: string;
  /// The path relative to the base URL (decoded, as axum's `Path` gave it).
  path: string;
  /// The query of the caller's URI (`OriginalUri::query()`): `null` without `?`, `""` for a bare `?`.
  query: string | null;
  request: ProxyRequest;
  /// The caller's request signal, aborted when it disconnects.
  signal: AbortSignal;
}

interface CallDetails {
  state: AppState;
  actor: Actor;
  connection: ConnectionRow;
  method: string;
  path: string;
  /// `performance.now()` when the call started.
  started: number;
  /// The caller's request signal, aborted when it disconnects.
  signal: AbortSignal;
}

async function proxyCall(input: ProxyInput): Promise<Response> {
  const started = performance.now();
  const { state, actor, slug, path, query, request, signal } = input;
  requirePerson(actor);
  if (!validPath(path)) throw invalidPath();
  const found = await connection(state, slug);
  connected(signal);
  const method = request.method;
  const required: AccessLevel = method === "GET" || method === "HEAD" ? "read" : "write";
  const call: CallDetails = { state, actor, connection: found, method, path, started, signal };
  const allowed = await hasAccess(state, actor, found.id, required, signal);
  connected(signal);
  if (!allowed) {
    await logCall(call, 403);
    throw noGrant(slug, method, required);
  }
  return proxyUpstream(call, query, request);
}

/**
 * The 403 of a call without the grant it needs. Status, code and message are v0.2.5's.
 * The hint says what to ask for, since `connections:grant` is no permission an admin can hand out in Access.
 */
export function noGrant(slug: string, method: string, required: AccessLevel): OmzError {
  const hint =
    required === "write"
      ? `${method} needs a write grant on ${slug}; a read grant only allows GET and HEAD. ` +
        `Ask for write access with omzero connections request access.`
      : `You have no grant on ${slug}. Ask for access with omzero connections request access, ` +
        `or in the app under Connections; one of its approvers decides.`;
  return OmzError.domain(403, "forbidden", "missing permission connections:grant", hint);
}

async function proxyUpstream(call: CallDetails, query: string | null, request: ProxyRequest): Promise<Response> {
  const { state, connection: found } = call;
  const upstreamUrl = makeUrl(found, call.path, query);
  const headers: HeaderMap = new Map([...request.headers].map(([name, values]) => [name, [...values]]));
  stripRequestHeaders(headers);
  const authKind = parseAuthKind(found.auth_kind);
  const secret = found.secret_ciphertext !== null ? await decryptSecret(state, found.secret_ciphertext) : null;
  connected(call.signal);
  applyAuth(headers, upstreamUrl, authKind, secret, found);
  const response = await sendUpstream(call, upstreamUrl, headers, request);
  try {
    // A disconnect drops this awaited log operation and its response, as in Rust.
    await logCall(call, response.status);
  } catch (error) {
    await discard(response);
    throw error;
  }
  return responseFromUpstream(response);
}

async function sendUpstream(call: CallDetails, upstreamUrl: URL, headers: HeaderMap, request: ProxyRequest): Promise<Response> {
  let body: Uint8Array;
  try {
    body = await request.body();
  } catch (error) {
    connected(call.signal);
    log.debug("proxy request body was not read", { error: errorChain(asError(error)) });
    throw bodyTooLarge();
  }
  connected(call.signal);
  const send = async (): Promise<Response | UpstreamError> => {
    try {
      return await sendOnce(call.state.http(), call.method, upstreamUrl, headers, body, call.signal);
    } catch (error) {
      if (error instanceof ClientGone || call.signal.aborted) throw new ClientGone();
      return asUpstreamError(error);
    }
  };
  let result = await send();
  if (result instanceof UpstreamError && retryable(result)) {
    warnFailure(call, result, "upstream connection failed before a response, retrying once");
    result = await send();
  }
  if (!(result instanceof UpstreamError)) return result;
  const [status, code] = result.isTimeout() ? [504, "upstream_timeout"] : [502, "upstream_error"];
  warnFailure(call, result, "upstream request failed");
  await logCall(call, status);
  throw proxyFailed(code, status);
}

/// Logs a failed send with its whole cause chain. The URL is never part of it: it can carry a query secret.
function warnFailure(call: CallDetails, error: UpstreamError, message: string): void {
  log.warn(message, {
    connection: call.connection.slug,
    method: call.method,
    path: call.path,
    error: errorChain(error),
  });
}

/// One send with the 30-second timeout on core's client, cancelled when the caller disconnects.
async function sendOnce(
  client: HttpClient,
  method: string,
  url: URL,
  headers: HeaderMap,
  body: Uint8Array,
  signal: AbortSignal,
): Promise<Response> {
  return fetchUpstream(client, url.href, method, headers, body, UPSTREAM_TIMEOUT_MS, signal);
}

/// The answer, streamed back with its status and every header except the hop-by-hop ones.
function responseFromUpstream(response: Response): Response {
  const headers = new Headers(response.headers);
  stripHopByHop(headers);
  const body = NULL_BODY_STATUS.has(response.status) ? null : response.body;
  try {
    // No reason phrase: hyper wrote the canonical one for the status, never the upstream's.
    return new Response(body, { status: response.status, headers });
  } catch (error) {
    log.error("upstream response could not be built", { error: String(error) });
    throw proxyFailed("upstream_response_invalid", 502);
  }
}

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

async function connection(state: AppState, slug: string): Promise<ConnectionRow> {
  const sql = state.db().sql;
  let rows: ConnectionRow[];
  try {
    rows = [
      ...(await sql.unsafe(
        "SELECT id, name, slug, description, base_url, auth_kind, auth_parameter, secret_ciphertext " +
          "FROM omz.connections WHERE slug = $1",
        [slug],
      )),
    ] as unknown as ConnectionRow[];
  } catch (error) {
    throw OmzError.from(error);
  }
  const row = rows[0];
  if (row === undefined) throw OmzError.notFound("connection");
  return row;
}

/// A path the proxy may forward: no backslash, control byte, `..` segment or encoded `.`, `/` or `\`.
export function validPath(path: string): boolean {
  const normalized = path.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return (
    !path.includes("\\") &&
    !hasAsciiControl(path) &&
    path.split("/").every((segment) => segment !== "..") &&
    !normalized.includes("%2e") &&
    !normalized.includes("%2f") &&
    !normalized.includes("%5c")
  );
}

/// `bytes().any(|byte| byte.is_ascii_control())`: 0x00 to 0x1f and 0x7f.
function hasAsciiControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/// The upstream URL: the base URL, then `path`, then `query` (or no query at all), as rust-url built it.
export function makeUrl(found: ConnectionRow, path: string, query: string | null): URL {
  const base = found.base_url.replace(/\/+$/, "");
  const suffix = path.replace(/^\/+/, "");
  const target = suffix === "" ? base : `${base}/${suffix}`;
  let url: URL;
  try {
    url = new URL(target);
  } catch (error) {
    log.error("invalid configured upstream URL", { error: String(error) });
    throw proxyFailed("upstream_url_invalid", 502);
  }
  setQuery(url, query);
  return url;
}

/// rust-url's `set_query`: `null` removes the query, `""` keeps a bare `?`.
function setQuery(url: URL, query: string | null): void {
  url.search = query === null ? "" : `?${query}`;
}

/// rust-url's `query()`: `null` when the URL has no `?`.
function queryOf(url: URL): string | null {
  const href = url.href;
  const hash = href.indexOf("#");
  const head = hash === -1 ? href : href.slice(0, hash);
  const mark = head.indexOf("?");
  return mark === -1 ? null : head.slice(mark + 1);
}

function parseAuthKind(value: string): AuthKind {
  switch (value) {
    case "bearer":
    case "header":
    case "basic":
    case "query":
    case "none":
      return value;
    default:
      throw invalidDatabaseValue("authentication kind");
  }
}

/// Puts the upstream secret where the connection's sign-in kind wants it.
export function applyAuth(
  headers: HeaderMap,
  url: URL,
  kind: AuthKind,
  secret: string | null,
  found: Pick<ConnectionRow, "auth_parameter">,
): void {
  if (secret === null) {
    if (kind === "none") return;
    throw missingSecret();
  }
  switch (kind) {
    case "bearer":
      insertAuth(headers, "authorization", `Bearer ${secret}`);
      return;
    case "header": {
      const name = found.auth_parameter;
      if (name === null) throw invalidDatabaseValue("header authentication name");
      if (!isHeaderName(name)) {
        log.error("invalid stored authentication header name", { error: "InvalidHeaderName" });
        throw invalidDatabaseValue("header authentication name");
      }
      insertAuth(headers, name, secret);
      return;
    }
    case "basic":
      insertAuth(headers, "authorization", `Basic ${Buffer.from(secret, "utf8").toString("base64")}`);
      return;
    case "query": {
      const name = found.auth_parameter;
      if (name === null) throw invalidDatabaseValue("query authentication name");
      const current = queryOf(url) ?? "";
      const pair = `${formUrlEncode(name)}=${formUrlEncode(secret)}`;
      setQuery(url, current === "" ? pair : `${current}&${pair}`);
      return;
    }
    case "none":
      return;
  }
}

/// `HeaderMap::insert`: the value replaces the name's values where it stands, or goes last; kept byte for byte.
function insertAuth(headers: HeaderMap, name: string, value: string): void {
  if (!isHeaderValue(value)) {
    log.error("invalid stored authentication secret header", { error: "InvalidHeaderValue" });
    throw invalidDatabaseValue("authentication secret");
  }
  headers.set(name.toLowerCase(), [value]);
}

/// `http::HeaderValue::from_str(value).is_ok()`: visible ASCII, space and tab only.
function isHeaderValue(value: string): boolean {
  return /^[\t\u0020-\u007e]*$/.test(value);
}

/// `form_urlencoded::byte_serialize`, which is the `application/x-www-form-urlencoded` serializer.
export function formUrlEncode(text: string): string {
  return new URLSearchParams([["", text]]).toString().slice(1);
}

const REQUEST_DROPPED = [
  "accept-encoding",
  "authorization",
  "connection",
  "content-length",
  "cookie",
  "host",
  "origin",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "keep-alive",
];

const RESPONSE_DROPPED = [
  "connection",
  "content-length",
  "host",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "keep-alive",
];

/// Drops caller credentials, cookies, origin, hop-by-hop headers, and names listed in `Connection`.
export function stripRequestHeaders(headers: HeaderMap): void {
  const named = connectionTokens(headers.get("connection") ?? []);
  for (const name of REQUEST_DROPPED) headers.delete(name);
  for (const name of named) headers.delete(name);
}

/// Drops hop-by-hop response headers and names listed in the response's `Connection` header.
export function stripHopByHop(headers: Headers): void {
  const value = headers.get("connection");
  const named = connectionTokens(value === null ? [] : [value]);
  for (const name of RESPONSE_DROPPED) headers.delete(name);
  for (const name of named) headers.delete(name);
}

/// The header names listed in the `Connection` values (`get_all`), skipping a value that is not visible ASCII.
export function connectionTokens(values: string[]): string[] {
  return values
    .filter((value) => /^[\t\u0020-\u007e]*$/.test(value))
    .flatMap((value) => value.split(","))
    .map((token) => token.trim())
    .filter((token) => isHeaderName(token))
    .map((token) => token.toLowerCase());
}

/// Writes the call-log row and, for writes, the audit entry.
/// A disconnect before commit rolls back the transaction, matching a dropped sqlx future.
async function logCall(call: CallDetails, status: number): Promise<void> {
  connected(call.signal);
  const actorId = requirePerson(call.actor);
  const durationMs = Math.floor(performance.now() - call.started);
  const id = newId();
  const db = call.state.db();
  try {
    await db.sql.begin(async (tx) => {
      connected(call.signal);
      await tx.unsafe(
        "INSERT INTO omz.connections_calls " +
          "(id, actor_id, connection_id, connection_slug, method, path, status, duration_ms) " +
          "VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [id, actorId, call.connection.id, call.connection.slug, call.method, call.path, status, durationMs],
      );
      connected(call.signal);
      if (call.method !== "GET" && call.method !== "HEAD") {
        await audit.record(
          tx,
          call.actor,
          "connections.proxy.write",
          `connection:${call.connection.slug}`,
          sortKeys({ method: call.method, path: call.path, status }),
        );
        connected(call.signal);
      }
    });
  } catch (error) {
    if (error instanceof ClientGone) throw error;
    throw OmzError.from(error);
  }
}

// Request parts as axum extracted them

/// The query of the request URI: `null` without `?`, else what follows the first `?`.
function requestQuery(url: string): string | null {
  const hash = url.indexOf("#");
  const head = hash === -1 ? url : url.slice(0, hash);
  const mark = head.indexOf("?");
  return mark === -1 ? null : head.slice(mark + 1);
}

/// The caller's request; its body is read only when the proxy sends it.
function incoming(c: Context<OmzEnv>): ProxyRequest {
  return { method: c.req.method, headers: headerMap(c.req.raw.headers), body: () => readBody(c.req.raw) };
}

/// The whole body, failing past [`MAX_BODY_BYTES`] (`axum::body::to_bytes(body, MAX_BODY_BYTES)`).
async function readBody(request: Request): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_BODY_BYTES) throw new RangeError("length limit exceeded");
  const stream = request.body;
  if (stream === null) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new RangeError("length limit exceeded");
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/// Parses a node:http request target of at most 0xfffe bytes with no controls or spaces.
/// It splits at `?`, removes `#fragment`, and returns `null` for a refused target.
/// As v0.2.5 (http's `PathAndQuery`), the path also refuses `<`, `>` and `` ` ``, and the query `<`, `>` and `"`.
export function parsePathAndQuery(text: string): { query: string | null } | null {
  if (text === "" || /[^\u0021-\uffff]/.test(text) || Buffer.byteLength(text, "utf8") > 0xfffe) return null;
  const hash = text.indexOf("#");
  const head = hash === -1 ? text : text.slice(0, hash);
  const question = head.indexOf("?");
  const path = question === -1 ? head : head.slice(0, question);
  const query = question === -1 ? null : head.slice(question + 1);
  if (/[<>`]/.test(path) || (query !== null && /[<>"]/.test(query))) return null;
  return { query };
}

// Sending upstream

/// Classifies send failures by reqwest's error kind.
/// The message contains the underlying cause without the URL.
export class UpstreamError extends Error {
  readonly kind: "builder" | "request" | "redirect";
  readonly #connect: boolean;
  readonly #timeout: boolean;
  readonly #resent: boolean;

  constructor(
    kind: "builder" | "request" | "redirect",
    options: { connect?: boolean; timeout?: boolean; resent?: boolean; cause?: Error } = {},
  ) {
    super(options.cause?.message ?? kind, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "UpstreamError";
    this.kind = kind;
    this.#connect = options.connect ?? false;
    this.#timeout = options.timeout ?? false;
    this.#resent = options.resent ?? false;
  }

  /// Core's client sent the request again on a new connection after a pooled connection closed.
  /// The client's retry has already occurred.
  isResent(): boolean {
    return this.#resent;
  }

  isTimeout(): boolean {
    return this.#timeout;
  }

  isConnect(): boolean {
    return this.#connect;
  }

  isRequest(): boolean {
    return this.kind === "request";
  }
}

/// A send failed before a response arrived, such as on a closed pooled keep-alive connection.
/// The buffered body can be sent again unless core's client already sent it twice.
/// A call never sends its body more than twice, matching Rust.
export function retryable(error: UpstreamError): boolean {
  return !error.isTimeout() && !error.isResent() && (error.isConnect() || error.isRequest());
}

/// The error and every cause under it, as `outer: inner: root`.
export function errorChain(error: Error): string {
  let text = error.message;
  let source: unknown = error.cause;
  while (source !== undefined && source !== null) {
    const causeText = source instanceof Error ? source.message : String(source);
    if (!text.endsWith(causeText)) text = `${text}: ${causeText}`;
    source = source instanceof Error ? source.cause : undefined;
  }
  return text;
}

/// Sends one request through core's client, following reqwest's framing and redirect behavior.
/// The answer remains undecoded. The full exchange, including the body, is cancelled after `timeoutMs` or when `caller` aborts.
/// Throws [`UpstreamError`], or [`ClientGone`] after the caller aborts.
export async function fetchUpstream(
  client: HttpClient,
  url: string,
  method: string,
  headers: HeaderMap | Headers,
  body: Uint8Array,
  timeoutMs: number,
  caller?: AbortSignal,
): Promise<Response> {
  const parsed = parseUrl(url);
  if (parsed instanceof Error) throw new UpstreamError("builder", { cause: plainCause(parsed) });
  if (gone(caller)) throw new ClientGone();
  try {
    return await client.fetch(url, {
      method,
      headers: headers instanceof Headers ? headers : pairsOf(headers),
      body,
      signal: caller ?? null,
      timeoutMs,
    });
  } catch (error) {
    if (gone(caller)) throw new ClientGone();
    throw classify(error);
  }
}

/// Classifies core client failures as reqwest would: redirect, builder, timeout, or request errors.
/// Reqwest counts a connect timeout as both a timeout and a connection failure.
/// A connection failure means the request failed before establishing a connection.
function classify(error: unknown): UpstreamError {
  if (error instanceof UpstreamError) return error;
  // Core's redirect and scheme errors name the URL, which may carry a secret, so the cause is plainCause's text.
  if (error instanceof RedirectError) return new UpstreamError("redirect", { cause: plainCause(error) });
  if (error instanceof BadScheme) return new UpstreamError("builder", { cause: plainCause(error) });
  const { name, code } = (typeof error === "object" && error !== null ? error : {}) as { name?: unknown; code?: unknown };
  if (name === "TimeoutError") return new UpstreamError("request", { timeout: true, cause: plainCause(error) });
  const timeout = code === "ETIMEDOUT" || code === "ConnectionTimeout";
  return new UpstreamError("request", { connect: isConnectOrTimeout(error), timeout, resent: wasResent(error), cause: plainCause(error) });
}

/// Drops an answer nobody will read; its connection closes.
async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The answer is not needed.
  }
}

function asUpstreamError(error: unknown): UpstreamError {
  if (error instanceof UpstreamError) return error;
  return new UpstreamError("request", { cause: plainCause(error) });
}

/// The transport failure as a plain error whose text names its code and never the URL.
function plainCause(error: unknown): Error {
  const { code } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown };
  let message = error instanceof Error ? error.message : String(error);
  message = message.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*/gi, "<url>").trim();
  if (typeof code === "string" && code !== "" && !message.startsWith(code)) {
    message = message === "" ? code : `${code}: ${message}`;
  }
  return new Error(message);
}

/// The URL parser's error for `url`, or the URL.
function parseUrl(url: string): URL | Error {
  try {
    return new URL(url);
  } catch (error) {
    return asError(error);
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
