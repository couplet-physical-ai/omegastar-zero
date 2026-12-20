// The reverse proxy in front of every service.
// `/api/v1/<id>/*` goes through as it is, and `/modules/<id>/ui/*` goes to the service's `/ui/*`.
// Server credentials never reach a service. The caller is identified by `X-Omz-Actor`.
//
// The exchange and frame relay use the core proxy kit (`proxykit.ts`).
//
// Exchange and HTTP behavior:
// - Each exchange uses its own connection, as `send` did with hyper's `http1::handshake`.
//   Core's `dial` opens it. One core `Exchange` uses node:http on that socket to send the request.
//   The connection closes after the answer is read and the request body is written.
//   hyper closed it once its `SendRequest` was gone.
//
//   `CONNECT_TIMEOUT` allows 10 seconds for the service to take the connection.
//   `RESPONSE_TIMEOUT` allows 300 seconds for status and headers.
//   Either timeout returns 502 `service_unreachable`: "the service did not answer in time".
//
//   Connection refusal returns 502: "cannot connect to the service at <addr>".
//   Other exchange failures return 502: "HTTP exchange with the service failed".
//
//   The request line and service headers follow hyper's `Client::encode` behavior.
//   Names are lower-case, with no added `accept`, `user-agent`, `host` or `connection` header.
//   Headers keep the order described below.
//
//   Core's `setLength` frames the body, as hyper's `Client::set_length` did.
//   A body of known size keeps its `content-length`.
//   A body of unknown size gets `transfer-encoding: chunked` after the other headers and is sent chunked.
//   `GET`, `HEAD` and `CONNECT` send no body, as hyper did.
//   The body streams with backpressure. The client's body is not read while the service's connection is full.
// - Informational answers are skipped. `HEAD`, `204` and `304` have no body.
//   Other answers end by chunks, a length or the end of the connection.
//   The body streams back unbuffered through core's `bodyOf`.
//   Bun.serve frames it for the client and stops reading the service while the client is behind.
//   If the service cuts its body short, the client's answer is cut short too.
//   A client disconnect closes the service connection, as dropping the handler's future did with hyper's connection.
//
// - WebSocket upgrades use the same exchange. Answers other than `101` go back as above.
//   On `101`, core's `Exchange` hands over the connection and `server.upgrade` switches the client.
//   The client's `101` includes service headers and headers the server layers add to every answer, including
//   `x-omz-version` and the hostnames front's headers from core's `upgradeHeaders`.
//
//   `Bridge` relays messages, close codes, pings and pongs in both directions with backpressure.
//   On the service side, npm `ws` reads and writes frames through core's re-exports.
//   Its `Receiver` acts as a client (`isServer: false`) and has no message size limit (`maxPayload: 0`).
//   The relay also had no message size limit.
//
//   Its `Sender` masks frames and uses the socket node:http handed over.
//   The service therefore receives the handshake described above byte for byte.
//   Core's `openUpstream` ws client would write its own key and `Connection: Upgrade`.
//
// Differences caused by Bun.serve between the client and proxy:
// - Other upgrades: the Rust proxy forwarded every request with `Upgrade` and `Connection: upgrade`.
//   It kept both headers and set `Connection: upgrade`.
//   On `101 Switching Protocols`, it returned the service's headers and empty body to the client.
//   It spliced both connections byte for byte with `hyper::upgrade::on` and `copy_bidirectional`.
//   The splice continued until either side closed, for `h2c`, custom protocols and other upgrades.
//
//   `Bun.serve` cannot hand over the client's raw socket after `101`.
//   It only hands over WebSocket connections through `server.upgrade`.
//   A non-WebSocket upgrade therefore reaches the service as a plain request without `Upgrade` or `Connection`.
//   RFC 9110 §7.8 allows a server to ignore an offered upgrade.
//   The service's answer goes back as usual, but a `101` still returns 502 `service_unreachable`.
//   The same applies to an in-process WebSocket handshake without a Bun server to switch it.
// - permessage-deflate: the Rust proxy passed the client's `sec-websocket-extensions` offer to the service.
//   It spliced the negotiated connection, including compressed frames.
//   The relay reads and writes plain frames, so it omits the offer and negotiates no extension.
//
// - The client's `101`: Rust sent the service's `101` headers as received.
//   Those included `upgrade`, `connection`, `sec-websocket-accept` and `date`.
//   hyper added `date` only when the service sent none.
//   `server.upgrade` writes `Upgrade: websocket`, `Connection: Upgrade` and `Sec-WebSocket-Accept` itself.
//   The accept value is the same because it is computed from the same key.
//   The service's copies of those three headers are omitted rather than doubled.
//   The service's `date` passes through, and Bun adds one when there is none.
//
// - WebSocket backpressure from client to service: the byte tunnel stopped reading the client while the service
//   did not read.
//   Bun 1.4.3 cannot pause a client's WebSocket. `pause` and `resume` are used where Bun supports them.
//   Otherwise, at most `MAX_UNSENT_BYTES` (64 MiB) wait for the service.
//   The client then closes with 1013 (try again later).
//
// - Bun frames answers as chunked or with Content-Length. The body bytes and status are unchanged.
//   hyper kept the service's framing: `content-length` stayed as is, while chunked or close-delimited answers
//   went out chunked.
// - hyper's `http::HeaderMap` determined header order.
//   Each name appeared once, in its first position, with its values together.
//   A replacement kept its position. Removing a header gave its slot to the last header (swap-remove).
//
//   Here, headers are a plain ordered list.
//   The service gets the client's headers in the order Bun.serve hands them over.
//   The proxy's added headers follow: `cookie`, `connection`, the actor token, `x-request-id` and `host`.
//   It also adds `x-forwarded-*` headers.
//   Thus, a client's `x-request-id` follows the actor token instead of keeping its original place.
//
//   The client gets service headers in arrival order, with repeated names ungrouped.
//   Hop-by-hop headers are omitted without reordering, and `x-request-id` is last.
//   The set of headers is unchanged.
// - Bun.serve writes a streamed answer's head with its first body bytes (oven-sh/bun#48449).
//   hyper's server flushed the head as soon as it arrived.
// - Bun.serve sorts request headers by name and joins repeated ones into one value.
//   It joins cookies with `; ` and other headers with `, `.
//   hyper kept the client's order and separate lines.
//   Bun resolves `.` and `..` in the target and turns `\` into `/`.
//   hyper kept the target as sent. Requests made in-process keep their target.
// - Bun.serve writes its own reason phrase, while hyper kept a non-standard phrase.
//   It capitalizes well-known header names and writes them first.
//   It joins repeated headers except `set-cookie` and writes no trailers.
//   Fetch's `Response` cannot represent status codes 600 to 999, so those return 502.
//   A `205` response body is dropped.
// Differences caused by node:http (`llhttp`) in core's `Exchange`, rather than hyper (`httparse`),
// are pinned in proxy.test.ts:
// - Chunk sizes in a chunked request body use lower-case hex ("1a"). hyper used upper-case ("1A").
// - node:http accepts answers hyper refused with 502: more than 100 headers (`DEFAULT_MAX_HEADERS`),
//   and `transfer-encoding` on an HTTP/1.0 answer.
// - node:http refuses answers hyper accepted with 502: `transfer-encoding` with `content-length`.
//   hyper let the transfer coding win and dropped the length.
//   node:http also refuses agreeing repeated lengths (`content-length: 2, 2` or two `content-length: 2` lines),
//   and lines ending in a bare LF.
// - The longest answer head is core's `MAX_HEADER_SIZE` (480 KiB).
//   hyper's limit depended on the size of each read.
//   On loopback, its nominal limit was 8192 + 4096 × 100 bytes, about 490 to 500 KiB.
// - node:http can refuse to write a request head (`request` error).
//   Bun.serve passes header bytes as latin1, all of which node:http writes, so this does not happen there.
//   If the service has taken the connection, the failure returns 400 `bad_service_request`.
//   A service that is down returns 502 first. hyper built the request before connecting.
// - For an in-process request with both `transfer-encoding` and invalid `content-length`, Bun.serve returns 400.
//   The request goes out chunked with the length omitted, as core's `setLength` specifies.
// - If a body breaks off, an in-process caller's stream errors without a reason through core's `bodyOf`.
//   The connection error remains in the log.
// Differences caused by ws reading service frames as an RFC 6455 client are pinned in proxy.test.ts.
// The relay previously had its own reader, which passed on frames it could parse.
// - A protocol error closes the client with ws's close code (`receiverCloseCode`) and drops the service connection.
//   ws uses 1002 for masked frames, reserved bits without an extension, control frames over 125 bytes or fragmented,
//   one-byte close bodies, and close codes that cannot go on the wire.
//
//   Those invalid close codes are 1004 to 1006, 1015 to 2999, values below 1000, and values 5000 or higher.
//   An invalid UTF-8 close reason uses 1007.
//   A length over 2^53 - 1 uses 1009; it previously used 1002.
//   Unknown opcodes, continuations without a message and new messages inside a fragmented message use 1002.
//   Invalid UTF-8 text uses 1007.
//   The Rust proxy spliced such frames through, and the client's own WebSocket failed them.
//
// Handlers answer with a `Response` for every failure, as the Rust handlers returned `into_response()`.

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import type { Context } from "hono";
import type { WSContext, WSEvents, WSMessageReceive } from "hono/ws";

import {
  type Actor,
  actorOf,
  type Answer,
  type AppState,
  arrived,
  bodyOf,
  dial,
  errorResponse,
  Exchange,
  ExchangeError,
  logger,
  newId,
  OmzError,
  type OmzEnv,
  type OutBody,
  parseIpAddr,
  pause,
  rawPairs,
  Receiver,
  receiverCloseCode,
  Rejection,
  RETRY_WAIT_MS,
  sendAgain,
  Sender,
  setLength,
  SocketAddr,
  upgradeHeaders,
} from "../../core/index.ts";
import { me } from "../identity/index.ts";
import { ID, isAgentCall } from "./index.ts";
import { allPermissions, isPublic, type Manifest } from "./manifest.ts";
import { address } from "./runtime.ts";
import { owning, type Route, route, rowPort } from "./store.ts";
import { claims, signer, type Who } from "./token.ts";

const log = logger("omz_services::proxy");

/** The header that carries the actor token. */
export const ACTOR_HEADER = "x-omz-actor";
const REQUEST_ID = "x-request-id";
/** How long the service has to take the connection (`CONNECT_TIMEOUT`). */
const CONNECT_TIMEOUT_MS = 10_000;
/** How long the service may take to answer with its status and headers (`RESPONSE_TIMEOUT`). */
const RESPONSE_TIMEOUT_MS = 300_000;
const SESSION_COOKIE = "omz_session";
const HOP_BY_HOP: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
/** Request headers the proxy sets itself. */
const ADDED: ReadonlySet<string> = new Set(["authorization", "cookie", "host", REQUEST_ID]);
/** Statuses whose answers have no body; `Response` refuses one. */
const NULL_BODY = new Set([204, 205, 304]);

function noRoute(): Response {
  return OmzError.notFound("route").toResponse();
}

function disabled(id: string): Response {
  return OmzError.domain(
    404,
    "module_disabled",
    `the ${id} module is disabled`,
    "An admin can enable it under Settings, Modules.",
  ).toResponse();
}

/** Whether the service host module is on (`PATCH /api/modules/services`). */
export function hostingEnabled(state: AppState): boolean {
  return state.module(ID)?.isEnabled() === true;
}

/** `/api/*` paths no built-in module serves: the service whose prefix owns the path, else `404`. */
export async function api(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  if (!hostingEnabled(state)) return noRoute();
  const uri = requestUri(c.req.url);
  const db = state.dbIfAttached();
  if (db === undefined) return noRoute();
  let row: Route | null;
  try {
    row = await owning(db.pool(), uri.path);
  } catch (error) {
    return errorResponse(error, uri.path);
  }
  if (row === null) return noRoute();
  if (!row.enabled) return disabled(row.id);
  const actor = actorOf(c);
  if (isPublic(row.manifest, uri.path) || actor.person() !== undefined) {
    return forward(c, state, row, actor, pathAndQuery(uri, uri.path));
  }
  return OmzError.unauthorized().toResponse();
}

/** `/modules/<id>/ui/*`: the service's static UI, anyone may load it. */
export async function ui(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const uri = requestUri(c.req.url);
  let id: string;
  let rest: string;
  try {
    [id, rest] = uiParams(c, uri.path);
  } catch (error) {
    return errorResponse(error, uri.path);
  }
  let row: Route | null;
  try {
    row = await route(state.db().pool(), id);
  } catch (error) {
    return errorResponse(error, uri.path);
  }
  if (row !== null && row.enabled && row.manifest.ui !== null) {
    return forward(c, state, row, actorOf(c), pathAndQuery(uri, `/ui/${rest}`));
  }
  if (row !== null && !row.enabled) return disabled(row.id);
  return noRoute();
}

/** The request target as hyper received it: the path and the query, without the fragment. */
interface Uri {
  path: string;
  query: string | null;
}

/** The path and query of an absolute request URL, left percent-encoded as they came. */
function requestUri(url: string): Uri {
  const scheme = url.indexOf("://");
  const start = url.indexOf("/", scheme === -1 ? 0 : scheme + 3);
  let target = start === -1 ? "/" : url.slice(start);
  const fragment = target.indexOf("#");
  if (fragment !== -1) target = target.slice(0, fragment);
  const mark = target.indexOf("?");
  return mark === -1 ? { path: target, query: null } : { path: target.slice(0, mark), query: target.slice(mark + 1) };
}

function pathAndQuery(uri: Uri, path: string): string {
  return uri.query === null ? path : `${path}?${uri.query}`;
}

/**
 * `Path<(String, String)>` of `/modules/{id}/ui/{*rest}`: both percent-decoded as axum does, a parameter that does
 * not decode to UTF-8 is 400 `Invalid URL: Invalid UTF-8 in `key``.
 */
function uiParams(c: Context<OmzEnv>, path: string): [string, string] {
  const match = /^\/modules\/([^/]+)\/ui\/(.+)$/s.exec(path);
  if (match === null) return [c.req.param("id") ?? "", c.req.param("rest") ?? ""];
  return [percentDecode(match[1] ?? "", "id"), percentDecode(match[2] ?? "", "rest")];
}

/**
 * `percent_decode(..).decode_utf8()` decodes each run of `%XX` escapes with `decodeURIComponent`.
 * A `%` without two hex digits stays unchanged.
 * Invalid UTF-8 in a run returns 400, as axum does.
 * Raw characters around each run are complete UTF-8 sequences.
 * Decoding runs separately therefore accepts and rejects the same inputs as decoding all bytes at once.
 */
function percentDecode(raw: string, key: string): string {
  try {
    return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => decodeURIComponent(run));
  } catch {
    throw new Rejection(400, `Invalid URL: Invalid UTF-8 in \`${key}\``);
  }
}

/**
 * The caller's permissions of `manifest`'s module: everything for admins and module admins, `read` with `write`,
 * and otherwise the module's permissions the roles or scopes name.
 */
export function modulePermissions(roles: readonly string[], manifest: Manifest): string[] {
  const id = manifest.id;
  const holds = (permission: string): boolean => roles.some((r) => r === "admin" || r === permission);
  const all = allPermissions(manifest);
  if (holds(`${id}:admin`)) return all;
  const read = `${id}:read`;
  const write = `${id}:write`;
  return all.filter((p) => holds(p) || (p === read && holds(write)));
}

/** The actor token for `actor` calling module `manifest`; `null` for anonymous callers. */
async function actorToken(state: AppState, actor: Actor, manifest: Manifest, agent: boolean): Promise<string | null> {
  let keyId: string | null;
  switch (actor.data.kind) {
    case "user":
      keyId = null;
      break;
    case "api_key":
      keyId = actor.data.key_id;
      break;
    case "anonymous":
    case "setup":
    case "local_root":
      return null;
  }
  const person = await me(state, actor);
  const kind = agent ? "agent" : keyId !== null ? "api_key" : "user";
  const who: Who = { id: person.id, email: person.email, name: person.name, kind, key_id: keyId };
  const made = claims(manifest.id, who, modulePermissions(person.roles, manifest));
  return await (await signer(state)).signToken(made);
}

/** `HeaderValue::to_str` and `HeaderValue::from_str` accept visible ASCII and tabs only. */
function isVisibleAscii(value: string): boolean {
  return /^[\t\x20-\x7e]*$/.test(value);
}

/** `to_ascii_lowercase`. */
function asciiLowercase(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function isUpgrade(headers: Headers): boolean {
  const connection = headers.get("connection");
  return (
    headers.has("upgrade") &&
    connection !== null &&
    isVisibleAscii(connection) &&
    asciiLowercase(connection).includes("upgrade")
  );
}

/** A header value the service gets, checked as `HeaderValue::from_str` checks it. */
function checked(value: string): string {
  if (!isVisibleAscii(value)) throw new InvalidHeader();
  return value;
}

/** The headers as `[name, value]` pairs, names lower-case, in the order they go out. */
export type Pairs = [string, string][];

/** The first value of `name` among `pairs`. */
function valueOf(pairs: Pairs, name: string): string | null {
  return pairs.find(([n]) => n === name)?.[1] ?? null;
}

/** The `Headers` of an answer, appended in the order of `pairs`. */
function headersOf(pairs: Pairs): Headers {
  const out = new Headers();
  for (const [name, value] of pairs) out.append(name, value);
  return out;
}

/**
 * The headers a service receives: the client's in the order they came, then the ones the proxy adds.
 * Hop-by-hop headers, server credentials, the session cookie, `x-omz-*` and `x-forwarded-*` stay out.
 * The actor token, the request id and the forwarding headers go in.
 */
export function serviceHeaders(
  incoming: Headers,
  addr: SocketAddr,
  token: string | null,
  client: SocketAddr | null,
): Pairs {
  const upgrade = isUpgrade(incoming);
  const headers: Pairs = [];
  incoming.forEach((value, name) => {
    const hop = HOP_BY_HOP.has(name) && !(upgrade && name === "upgrade");
    const ours = name.startsWith("x-omz-") || name.startsWith("x-forwarded-");
    if (!hop && !ours && !ADDED.has(name)) headers.push([name, value]);
  });
  // Bun joins repeated `Cookie` headers with `; `, so the pairs are those of every header.
  const cookie = incoming.get("cookie");
  const cookies =
    cookie !== null && isVisibleAscii(cookie)
      ? cookie
          .split(";")
          .map((pair) => pair.trim())
          .filter((pair) => pair !== "" && (pair.split("=")[0] ?? "").trim() !== SESSION_COOKIE)
      : [];
  if (cookies.length > 0) headers.push(["cookie", checked(cookies.join("; "))]);
  if (upgrade) headers.push(["connection", "upgrade"]);
  if (token !== null) headers.push([ACTOR_HEADER, checked(token)]);
  headers.push([REQUEST_ID, incoming.get(REQUEST_ID) ?? checked(newId())]);
  headers.push(["host", checked(addr.toString())]);
  headers.push(["x-forwarded-proto", "https"]);
  const host = incoming.get("host");
  if (host !== null) headers.push(["x-forwarded-host", host]);
  if (client !== null) headers.push(["x-forwarded-for", checked(client.ip)]);
  return headers;
}

/** A header value that cannot go out. */
export class InvalidHeader extends Error {
  constructor() {
    super("a header cannot be forwarded");
    this.name = "InvalidHeader";
  }
}

/** Which side of the exchange with the service failed. */
export type ProxyErrorKind = "header" | "request" | "connect" | "timeout" | "http";

/** A failed exchange with a service: 400 when the request cannot be built, else 502. */
export class ProxyError extends Error {
  private constructor(
    readonly kind: ProxyErrorKind,
    message: string,
    cause: unknown,
    /** The client went away first: nobody reads the answer, and axum logged nothing (it dropped the handler). */
    readonly abandoned = false,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ProxyError";
  }

  static header(source: InvalidHeader): ProxyError {
    return new ProxyError("header", source.message, source);
  }

  static request(cause: unknown): ProxyError {
    return new ProxyError("request", "cannot build the request to the service", cause);
  }

  static connect(addr: SocketAddr, cause: unknown): ProxyError {
    return new ProxyError("connect", `cannot connect to the service at ${addr.toString()}`, cause);
  }

  static timeout(): ProxyError {
    return new ProxyError("timeout", "the service did not answer in time", undefined);
  }

  static http(cause: unknown): ProxyError {
    return new ProxyError("http", "HTTP exchange with the service failed", cause);
  }

  /** The exchange stopped because the client went away. */
  static abandoned(cause: unknown): ProxyError {
    return new ProxyError("http", "HTTP exchange with the service failed", cause, true);
  }

  intoResponse(): Response {
    if (!this.abandoned) log.warn("service proxy failed", { error: describe(this) });
    const [status, code, hint] =
      this.kind === "header" || this.kind === "request"
        ? [400, "bad_service_request", "Check the request path and headers."]
        : [
            502,
            "service_unreachable",
            "Check that the service runs: services.get shows its status, services.logs its output.",
          ];
    const error = OmzError.domain(status, code, this.message, hint);
    return this.abandoned ? error.toResponse() : errorResponse(error, "");
  }
}

function describe(error: Error): string {
  const cause = error.cause;
  if (cause === undefined) return `${error.name}: ${error.message}`;
  return `${error.name}: ${error.message}: ${cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)}`;
}

async function forward(
  c: Context<OmzEnv>,
  state: AppState,
  row: Route,
  actor: Actor,
  target: string,
): Promise<Response> {
  const path = requestUri(c.req.url).path;
  let token: string | null;
  try {
    token = await actorToken(state, actor, row.manifest, isAgentCall(c));
  } catch (error) {
    return errorResponse(error, path);
  }
  let addr: SocketAddr;
  try {
    addr = await address(state, row.manifest, rowPort(row));
  } catch (error) {
    return errorResponse(error, path);
  }
  try {
    return await send(c, addr, target, token);
  } catch (error) {
    if (error instanceof ProxyError) return error.intoResponse();
    return errorResponse(error, path);
  }
}

/** What the proxy needs of the Bun server that took the request (`c.env.server`, or `c.env` itself). */
interface BunServer {
  upgrade?: (request: Request, options: { headers?: Headers; data: unknown }) => boolean;
  requestIP?: (request: Request) => { address: string; port: number } | null;
}

function bunServer(c: Context<OmzEnv>): BunServer | null {
  const env = c.env as unknown;
  if (env === null || typeof env !== "object") return null;
  const server = "server" in env ? (env as { server: unknown }).server : env;
  return server !== null && typeof server === "object" ? (server as BunServer) : null;
}

/** The TCP peer (`ConnectInfo<SocketAddr>`), when the server knows it. */
function clientOf(c: Context<OmzEnv>, server: BunServer | null): SocketAddr | null {
  const peer = c.get("peer") ?? (typeof server?.requestIP === "function" ? server.requestIP(c.req.raw) : null);
  if (peer === undefined || peer === null) return null;
  return new SocketAddr(parseIpAddr(peer.address) ?? peer.address, peer.port);
}

/** A WebSocket handshake `Bun.serve` can take over: a `GET` without a body, as RFC 6455 has it. */
function isWebSocketUpgrade(request: Request): boolean {
  const upgrade = request.headers.get("upgrade");
  const length = request.headers.get("content-length");
  return (
    request.method === "GET" &&
    upgrade !== null &&
    asciiLowercase(upgrade.trim()) === "websocket" &&
    request.headers.has("sec-websocket-key") &&
    !request.headers.has("transfer-encoding") &&
    (length === null || length.trim() === "0")
  );
}

/**
 * This matches the target `http::Uri` accepts through `scan_path_and_query`.
 * hyper writes the fragment-free target on the request line and preserves everything else, including `.` and `..`.
 * An invalid character returns `bad_service_request`.
 */
export function requestTarget(target: string): string {
  const scanned = scanTarget(target);
  if (scanned === null) throw ProxyError.request(new Error(`invalid request target ${JSON.stringify(target)}`));
  return scanned;
}

/** `u16::MAX - 1`: the longest URI `http` takes. */
const MAX_URI_LEN = 65_534;

function pathByte(code: number): boolean {
  return (
    code === 0x21 ||
    code === 0x22 ||
    (code >= 0x24 && code <= 0x3b) ||
    code === 0x3d ||
    (code >= 0x40 && code <= 0x5f) ||
    (code >= 0x61 && code <= 0x7e) ||
    code >= 0x80
  );
}

function queryByte(code: number): boolean {
  return code === 0x21 || (code >= 0x24 && code <= 0x3b) || code === 0x3d || (code >= 0x3f && code <= 0x7e) || code >= 0x80;
}

/** Whether `text` takes more than `MAX_URI_LEN` bytes as UTF-8. */
function tooLong(text: string): boolean {
  // Each UTF-16 unit takes one to three UTF-8 bytes, so only a long text needs encoding.
  return text.length * 3 > MAX_URI_LEN && new TextEncoder().encode(text).length > MAX_URI_LEN;
}

/** The target without its fragment, or `null` when `http` refuses it. */
function scanTarget(target: string): string | null {
  if (target === "" || tooLong(target)) return null;
  if (target === "*") return target;
  if (!["/", "?", "#"].includes(target.charAt(0))) return null;
  let i = 0;
  for (; i < target.length; i += 1) {
    const code = target.charCodeAt(i);
    if (code === 0x3f) break;
    if (code === 0x23) return target.slice(0, i);
    if (!pathByte(code)) return null;
  }
  for (i += 1; i < target.length; i += 1) {
    const code = target.charCodeAt(i);
    if (code === 0x23) return target.slice(0, i);
    if (!queryByte(code)) return null;
  }
  return target;
}

/**
 * Uses core's `dial` and `Exchange` for one connection per request, then streams the answer with hop-by-hop headers
 * removed and the request id added.
 * An accepted WebSocket upgrade switches the client to the relay.
 * Only tests override `limits`, Rust's `CONNECT_TIMEOUT` and `RESPONSE_TIMEOUT`.
 */
export async function send(
  c: Context<OmzEnv>,
  addr: SocketAddr,
  target: string,
  token: string | null,
  limits: Limits = LIMITS,
): Promise<Response> {
  const request = c.req.raw;
  const server = bunServer(c);
  const client = clientOf(c, server);
  const upgrading = isUpgrade(request.headers);
  const tunnel = upgrading && typeof server?.upgrade === "function" && isWebSocketUpgrade(request) ? server : null;
  let incoming = request.headers;
  if (upgrading && tunnel === null) {
    // Not an upgrade Bun can hand over (see the top of the file): the service gets a plain request.
    incoming = new Headers(request.headers);
    incoming.delete("upgrade");
  }
  let pairs: Pairs;
  try {
    pairs = serviceHeaders(incoming, addr, token, client);
  } catch (error) {
    if (error instanceof InvalidHeader) throw ProxyError.header(error);
    throw error;
  }
  const requestId = valueOf(pairs, REQUEST_ID);
  const path = requestTarget(target);
  // The relay reads and writes plain frames, so no extension (permessage-deflate) is negotiated with the service.
  if (tunnel !== null) pairs = pairs.filter(([name]) => name !== "sec-websocket-extensions");
  const method = request.method;
  // `setLength` adds the framing.
  const body = setLength(method, pairs, await outgoingBody(request));
  const { connectMs, responseMs } = limits;
  const signal = request.signal;
  let exchange: Exchange;
  let answer: Answer;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const socket = await dial([addr.ip], addr.port, connectMs, signal);
      exchange = new Exchange({ socket, method, target: path, headers: pairs, body, responseMs, signal });
    } catch (error) {
      throw failure(error, addr, signal);
    }
    try {
      answer = await exchange.answer;
      break;
    } catch (error) {
      // A pod being replaced can drop a connection it took: the request goes once more where that is safe.
      if (attempt === 1 && sendAgain(error, method, body) && (await pause(RETRY_WAIT_MS, signal))) continue;
      throw failure(error, addr, signal);
    }
  }
  if (answer.kind === "upgrade") {
    if (tunnel !== null) return upgradeClient(c, tunnel, request, answer.response, answer.socket, answer.head);
    exchange.abort();
    throw ProxyError.http(new Error("the service switched protocols on a request that did not ask to"));
  }
  return respond(exchange, method, answer.response, requestId);
}

/** core's [`ExchangeError`] as the proxy reports it; other errors as they are. */
function failure(error: unknown, addr: SocketAddr, gone: AbortSignal): unknown {
  if (!(error instanceof ExchangeError)) return error;
  switch (error.kind) {
    case "connect":
      return ProxyError.connect(addr, error.cause);
    case "timeout":
      return ProxyError.timeout();
    case "request":
      return ProxyError.request(error.cause);
    case "gone":
      return ProxyError.abandoned(error.cause);
    case "http":
      log.debug("service connection closed", { error: error.message });
      // The client went away first (its body broke off, say): axum had dropped the handler, nothing was logged.
      return gone.aborted ? ProxyError.abandoned(error.cause) : ProxyError.http(error.cause);
  }
}

/** The answer to the client: the service's status and headers (hop-by-hop ones out, the request id in). */
function respond(exchange: Exchange, method: string, answer: IncomingMessage, requestId: string | null): Response {
  const status = answer.statusCode ?? 0;
  if (status < 200 || status > 599) {
    exchange.abort();
    throw ProxyError.http(new Error(`the service answered ${status}, which a Response cannot carry`));
  }
  // The service's headers in their order, the hop-by-hop ones out, the request id last.
  const headers = new Headers();
  for (const [name, value] of rawPairs(answer.rawHeaders)) {
    if (!HOP_BY_HOP.has(name) && !(requestId !== null && name === REQUEST_ID)) headers.append(name, value);
  }
  if (requestId !== null) headers.append(REQUEST_ID, requestId);
  // `Client::decoder`: `HEAD`, `204` and `304` have no body, nor has a `content-length: 0`.
  const chunked = answer.headers["transfer-encoding"] !== undefined;
  const length = chunked ? null : contentLength(answer);
  const empty = method === "HEAD" || status === 204 || status === 304 || length === 0;
  let body: ReadableStream<Uint8Array> | Uint8Array | null = null;
  if (empty) answer.resume();
  else if (NULL_BODY.has(status)) exchange.abort();
  else body = (length !== null && hasType(headers) ? arrived(answer) : undefined) ?? bodyOf(answer, () => exchange.abort());
  return new Response(body, { status, headers });
}

/**
 * Whether Bun keeps the answer's own `Content-Type` for a body in memory.
 * Without one it adds `application/octet-stream`, which a streamed body does not get.
 * A body that has fully arrived with its length goes out in one write instead of as a stream, with the same bytes.
 */
function hasType(headers: Headers): boolean {
  const type = headers.get("content-type");
  return type !== null && type !== "";
}

/** The answer's `content-length`, when it has one valid one. */
function contentLength(answer: IncomingMessage): number | null {
  const value = answer.headers["content-length"];
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : null;
}

/** The time limits of an exchange. */
export interface Limits {
  /** `CONNECT_TIMEOUT`: the service takes the connection within this. */
  connectMs: number;
  /** `RESPONSE_TIMEOUT`: the answer's status and headers arrive within this, once connected. */
  responseMs: number;
}

const LIMITS: Limits = { connectMs: CONNECT_TIMEOUT_MS, responseMs: RESPONSE_TIMEOUT_MS };

const NO_BODY: OutBody = { kind: "none" };

/**
 * Core's `setLength` body forms match what hyper saw.
 * `none` means the stream ended immediately because there is no body or `content-length: 0`.
 * `stream` means the body has a length to keep or uses chunked encoding.
 * `bytes` represents an in-memory body from an in-process request.
 * That body has no framing headers (`Body::from(..)`).
 */
async function outgoingBody(request: Request): Promise<OutBody> {
  const stream = request.body;
  if (stream === null) return NO_BODY;
  if (request.headers.has("transfer-encoding")) return { kind: "stream", stream };
  const declared = request.headers.get("content-length")?.trim();
  if (declared !== undefined && /^[0-9]{1,19}$/.test(declared)) {
    return /^0+$/.test(declared) ? NO_BODY : { kind: "stream", stream };
  }
  return { kind: "bytes", bytes: new Uint8Array(await request.arrayBuffer()) };
}

/**
 * Removes handshake headers from the service's `101` before sending the client's response.
 * `server.upgrade` writes `Upgrade`, `Connection` and `Sec-WebSocket-Accept` itself.
 * The relay negotiates no extension.
 * hyper's server writes no body framing for a `101`.
 */
const HANDSHAKE = new Set([
  "upgrade",
  "connection",
  "sec-websocket-accept",
  "sec-websocket-extensions",
  "content-length",
  "transfer-encoding",
]);

/** Bytes from the client the relay holds for a service that reads slowly, when Bun cannot pause the client. */
const MAX_UNSENT_BYTES = 64 * 1024 * 1024;

/**
 * Switches the client after the service switches.
 * The client's `101` includes the service's headers, such as its chosen subprotocol and `date`.
 * It also includes the server layers' headers from core's `upgradeHeaders`, including `x-omz-version` and the hostnames front's.
 * A [`Bridge`] relays frames in both directions.
 */
function upgradeClient(
  c: Context<OmzEnv>,
  server: BunServer,
  request: Request,
  response: IncomingMessage,
  socket: Duplex,
  rest: Uint8Array,
): Response {
  const layers = Object.entries(upgradeHeaders(c)).map(([name, value]): [string, string] => [asciiLowercase(name), value]);
  const replaced = new Set(layers.map(([name]) => name));
  const answer = rawPairs(response.rawHeaders).filter(([name]) => !replaced.has(name));
  const headers = headersOf([...answer, ...layers].filter(([name]) => !HANDSHAKE.has(name)));
  const protocol = valueOf(answer, "sec-websocket-protocol");
  if (protocol === null) {
    // Without this Bun would answer the first protocol the client offered, which the service did not choose.
    try {
      request.headers.delete("sec-websocket-protocol");
    } catch {
      // a runtime whose request headers are immutable answers the first offered protocol
    }
  }
  const bridge = new Bridge(socket, rest);
  const data = { events: bridge.events(), url: new URL(request.url), protocol: protocol ?? "" };
  if (server.upgrade?.(request, { headers, data }) !== true) {
    bridge.stop();
    throw ProxyError.http(new Error("the client connection cannot be upgraded"));
  }
  return new Response(null);
}

// WebSocket frames on the service's connection: ws's `Receiver` and `Sender`, through core's re-exports

/** A client's message to the service: one whole frame, masked as a client's are (no extension compresses it). */
const TEXT = { binary: false, fin: true, mask: true };
const BINARY = { binary: true, fin: true, mask: true };

/** What the relay uses of Bun's `ServerWebSocket`. `pause`/`resume` exist from the Bun releases that have them. */
interface ClientSocket {
  send(data: string | Uint8Array): number;
  ping(data?: Uint8Array): number;
  pong(data?: Uint8Array): number;
  close(code?: number, reason?: string): void;
  terminate(): void;
  getBufferedAmount(): number;
  pause?: () => void;
  resume?: () => void;
}

/** The events the relay answers: Hono's, and core's `onPing`/`onPong`/`onDrain` (Bun's `ping`, `pong`, `drain`). */
interface BridgeEvents extends WSEvents {
  onPing: (data: Uint8Array) => void;
  onPong: (data: Uint8Array) => void;
  onDrain: () => void;
}

/** Client pings Bun has answered whose pongs from the service are still due (the oldest are forgotten). */
const MAX_PENDING_PINGS = 64;

function hexOf(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("hex");
}

/**
 * Relays one WebSocket between the client and service.
 * Bun's socket frames and unmasks client data.
 * The service socket is the one used for the handshake; ws's `Receiver` and `Sender` handle its client-side frames.
 * The Rust proxy spliced the connections byte for byte. This relay preserves the behavior at both ends:
 *
 * - Messages keep their order and type, text or binary. Fragments are joined into one message.
 *
 * - Close codes and reasons go both ways. Each side's answer to the other's close is returned.
 *
 * - Pings and pongs go both ways. Bun answers a client's ping itself.
 *   The service's pong to that ping is not passed on again, so the client gets one pong per ping.
 *
 * - Backpressure: a send returning -1 or a nonempty client buffer means the client has not taken the data.
 *   The relay pauses service reads until Bun's `drain` (`onDrain` in core) reports an empty client buffer.
 *   The service sees TCP backpressure.
 *   If the service is not reading, Bun pauses the client where possible.
 *   Without pause support, at most `MAX_UNSENT_BYTES` wait for the service.
 *   The client then closes with 1013 (try again later).
 *
 * - The end of either connection ends the other, abruptly unless a close handshake ended it.
 */
class Bridge {
  readonly #socket: Duplex;
  #rest: Uint8Array | null;
  /** Reads the service's frames, with no limit on a message's size (the byte tunnel had none). */
  readonly #receiver = new Receiver({ isServer: false, maxPayload: 0 });
  /** Writes the client's messages, pings, pongs and close to the service. */
  readonly #sender: Sender;
  #client: ClientSocket | null = null;
  /** Sends that wait for the client to open, or to take what it was sent. */
  #held: ((client: ClientSocket) => number)[] = [];
  /** The client has not taken what it was sent: the service is not read until the client's socket drains. */
  #slow = false;
  #pings: string[] = [];
  /** The client's socket closed. */
  #clientGone = false;
  /** The service sent its close frame. */
  #serviceClosed = false;
  /** The service's connection ended without a close frame: the client's ends once it has what it was sent. */
  #ending = false;
  /** Frames may still go to the service. */
  #writable = true;

  constructor(socket: Duplex, rest: Uint8Array) {
    this.#socket = socket;
    this.#rest = rest;
    this.#sender = new Sender(socket);
    socket.on("error", (error) => log.debug("service websocket closed", { error: error.message }));
    socket.on("close", () => this.#upstreamEnded());
    const receiver = this.#receiver;
    // ws has checked a text message's UTF-8 and joined its fragments.
    receiver.on("message", (data, binary) => this.#toClient((client) => client.send(binary ? data : data.toString())));
    receiver.on("ping", (data) => this.#toClient((client) => client.ping(data)));
    receiver.on("pong", (data) => this.#servicePong(data));
    receiver.on("conclude", (code, reason) => this.#closeFromService(code, reason.toString()));
    receiver.on("error", (error) => this.#brokenFrame(error));
  }

  events(): BridgeEvents {
    return {
      onOpen: (_event, ws) => this.#open(ws),
      onMessage: (event) => this.#fromClient(event.data),
      onClose: (event) => this.#clientClosed(event.code, event.reason),
      onError: () => this.#clientClosed(1006, ""),
      onPing: (data) => this.#clientPing(data),
      onPong: (data) => this.#write(() => this.#sender.pong(data, true)),
      onDrain: () => this.#drained(),
    };
  }

  /** Drops the service's connection. */
  stop(): void {
    this.#writable = false;
    this.#socket.destroy();
  }

  #open(ws: WSContext): void {
    this.#client = ws.raw as ClientSocket;
    const socket = this.#socket;
    socket.on("data", (chunk: Buffer) => this.#fromSocket(chunk));
    socket.on("drain", () => this.#client?.resume?.());
    this.#flush();
    const rest = this.#rest;
    this.#rest = null;
    if (rest !== null && rest.length > 0) this.#fromSocket(rest);
    if (!this.#slow && !this.#clientGone) socket.resume();
    this.#endIfIdle();
  }

  #fromSocket(chunk: Uint8Array): void {
    // The client is gone: writing to it failed in the byte tunnel, which then dropped the service too.
    if (this.#clientGone) {
      this.stop();
      return;
    }
    // ws's reader has ended at the service's close frame, or failed at a broken one: nothing more is read.
    if (!this.#receiver.writable) return;
    this.#receiver.write(chunk);
    if (this.#slow) this.#socket.pause();
  }

  /** The service's pong; one answering a client ping Bun has already answered is not passed on again. */
  #servicePong(data: Buffer): void {
    const due = this.#pings.indexOf(hexOf(data));
    if (due === -1) this.#toClient((client) => client.pong(data));
    else this.#pings.splice(due, 1);
  }

  /** The service closes: the client gets its code (none for 1005) and reason, and its answer goes back. */
  #closeFromService(code: number, reason: string): void {
    this.#serviceClosed = true;
    this.#toClient((client) => {
      try {
        if (code === 1005) client.close();
        else client.close(code, reason);
      } catch {
        client.close();
      }
      return 0;
    });
  }

  /** A frame that breaks the protocol: the client is closed with ws's code for it, the service is dropped. */
  #brokenFrame(error: Error): void {
    log.debug("service websocket closed", { error: error.message });
    this.#serviceClosed = true;
    const code = receiverCloseCode(error);
    this.#toClient((client) => {
      client.close(code, "");
      return 0;
    });
    this.stop();
  }

  /** Runs a send to the client now, or after what waits before it once the client has taken it. */
  #toClient(action: (client: ClientSocket) => number): void {
    if (this.#clientGone) return;
    const client = this.#client;
    if (client === null || this.#slow || this.#held.length > 0) {
      this.#held.push(action);
      return;
    }
    if (action(client) === -1) this.#slowDown();
  }

  /**
   * Pause service reads while the client has buffered data it has not taken.
   * Bun reports `drain` after the client's socket writes the buffered data (`onDrain` in core).
   */
  #slowDown(): void {
    this.#slow = true;
    this.#socket.pause();
  }

  /** Bun's `drain`: the client's socket took what was buffered for it. */
  #drained(): void {
    if (!this.#slow) return;
    this.#slow = false;
    this.#flush();
    if (!this.#slow && !this.#clientGone && this.#rest === null) this.#socket.resume();
    this.#endIfIdle();
  }

  #flush(): void {
    const client = this.#client;
    if (client === null) return;
    while (this.#held.length > 0 && !this.#slow && !this.#clientGone) {
      const action = this.#held.shift();
      if (action !== undefined && action(client) === -1) this.#slowDown();
    }
  }

  /**
   * A client's message: one frame to the service. A `Blob` ws reads itself, keeping later frames behind it (core's
   * `Sender` declaration does not list `Blob` yet; Hono's Bun adapter hands over strings and `ArrayBuffer`s).
   */
  #fromClient(data: WSMessageReceive): void {
    if (typeof data === "string") this.#write(() => this.#sender.send(data, TEXT));
    else {
      const frame = data instanceof Blob ? (data as unknown as Uint8Array) : new Uint8Array(data);
      this.#write(() => this.#sender.send(frame, BINARY));
    }
  }

  #clientPing(data: Uint8Array): void {
    this.#pings.push(hexOf(data));
    if (this.#pings.length > MAX_PENDING_PINGS) this.#pings.shift();
    this.#write(() => this.#sender.ping(data, true));
  }

  /**
   * Frames to the service, written by `frames` through ws's `Sender`; a service that does not read (the socket
   * wants a `drain`) pauses the client, or closes it past the limit.
   */
  #write(frames: () => void): void {
    if (!this.#writable) return;
    frames();
    const socket = this.#socket;
    if (!socket.writableNeedDrain) return;
    const client = this.#client;
    if (typeof client?.pause === "function") {
      client.pause();
    } else if (socket.writableLength > MAX_UNSENT_BYTES && client !== null && !this.#clientGone) {
      client.close(1013, "");
    }
  }

  /**
   * A close handshake sends the client's close frame and stream end to the service.
   * A dropped client connection drops the service connection, as in the byte tunnel.
   */
  #clientClosed(code: number, reason: string): void {
    if (this.#clientGone) return;
    this.#clientGone = true;
    this.#held = [];
    if (code === 1006) {
      this.stop();
      return;
    }
    // Bun reports wire-valid close codes: 1000 to 1003, 1007 to 1014, and 3000 to 4999.
    // It uses 1005 when no code was sent and 1006 when the connection drops.
    // ws's `Sender` can write each reported code. If it rejects one, no code goes out.
    this.#write(() => {
      try {
        this.#sender.close(code === 1005 ? undefined : code, reason, true);
      } catch {
        this.#sender.close(undefined, undefined, true);
      }
    });
    this.#writable = false;
    this.#socket.end();
  }

  /** The service's connection ended. */
  #upstreamEnded(): void {
    this.#writable = false;
    if (this.#serviceClosed || this.#clientGone) return;
    this.#ending = true;
    this.#endIfIdle();
  }

  /** Ends the client's connection abruptly once it has everything the service sent, as the byte tunnel did. */
  #endIfIdle(): void {
    const client = this.#client;
    if (!this.#ending || client === null || this.#held.length > 0 || this.#clientGone) return;
    if (client.getBufferedAmount() > 0) {
      this.#slowDown();
      return;
    }
    client.terminate();
  }
}
