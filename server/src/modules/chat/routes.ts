// Provides the caller's chat account, typed Zulip operations, and raw API and media proxies.

import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";

import {
  type AppState,
  actorOf,
  errorResponse,
  F64,
  i64Exact,
  jsonBody,
  jsonText,
  logger,
  OmzError,
  type OmzEnv,
  parseJsonBytes,
  u32,
} from "../../core/index.ts";
import {
  authenticatedRequest,
  compareKeys,
  ensureUp,
  externalHost,
  isHopHeader,
  proxyRequest,
  replyJson,
  type RequestBuilder,
  retryAfter,
  toJson,
  upstream,
} from "./api.ts";
import * as channels from "./channels.ts";
import { rawPath } from "./channels.ts";
import * as storage from "./storage.ts";
import { jsonResponse, sendForm, sendJson, serverRealmName } from "./zulip.ts";

const log = logger("omz_chat");

type Handler = (c: Context<OmzEnv>) => Promise<Response>;

/**
 * The module router (`routes::router`). Every answer passes through [`retryAfter`], as the Rust `map_response`
 * layer. The server's router answers 405 with `Allow` for another method, and lets a `/{*path}` catch-all take
 * only a non-empty rest of the path, as matchit did.
 */
export function router(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/chat-info", wrap((c) => chatInfo(state, c)));
  app.post("/api/v1/chat-request", wrap((c) => chatRequest(state, c)));
  app.post("/api/v1/chat-send", wrap((c) => chatSend(state, c)));
  app.post("/api/v1/chat-messages", wrap((c) => chatMessages(state, c)));
  app.get("/api/v1/chat-channels", wrap((c) => chatChannels(state, c)));
  app.get("/api/v1/chat-channels/archived", wrap((c) => channels.archived(state, c)));
  app.delete("/api/v1/chat-channels/:id", wrap((c) => channels.archive(state, c)));
  app.post("/api/v1/chat-channels/:id/unarchive", wrap((c) => channels.unarchive(state, c)));
  app.all("/api/v1/chat/*", wrap((c) => proxyApi(state, c)));
  app.get("/chat/user_uploads/*", wrap((c) => proxyMedia(state, c)));
  app.get("/chat/user_avatars/*", wrap((c) => proxyMedia(state, c)));
  return app;
}

/** Alias of [`router`], the name the module contract uses. */
export const routes = router;

function wrap(handler: Handler) {
  return async (c: Context<OmzEnv>): Promise<Response> => {
    let response: Response;
    try {
      response = await handler(c);
    } catch (error) {
      // With the request's signal: no `request failed` line for a client that went away, as core's `onError`.
      response = errorResponse(error, rawPath(c.req.url), c.req.raw.signal);
    }
    return retryAfter(response);
  };
}

/** The caller's chat account (`ChatInfo`). */
export interface ChatInfo {
  /** Rust `i64`, exact. */
  zulip_user_id: bigint;
  realm_name: string;
  email: string;
}

/** The body of `chat.request` (`ChatRequest`). */
export const ChatRequest = z.object({
  method: z.string(),
  path: z.string(),
  query: z.string().nullish(),
  /**
   * `Option<Value>`: core hands it over as serde_json's `Value` (`jsonValue`); JSON null is `None`. utoipa
   * documented it as a required `object`; `nonoptional` is a plain wrapper to core's serde (missing is `None`).
   */
  body: z.unknown().nullish().nonoptional().openapi({ type: "object" }),
});

/** Where `chat.send` delivers (`ChatTarget`, tagged by `type`). */
export type ChatTarget = { type: "channel"; name: string } | { type: "user"; user_id: bigint };

/// The variants list their fields before the tag, as utoipa documented them; serde reads the tag first anyway.
export const ChatTargetSchema = z.discriminatedUnion("type", [
  z.object({ name: z.string(), type: z.literal("channel") }),
  z.object({ user_id: i64Exact(), type: z.literal("user") }),
]);

/** The body of `chat.send` (`ChatSend`). */
export const ChatSend = z.object({
  to: ChatTargetSchema,
  topic: z.string().nullish(),
  content: z.string(),
});

/** A message for `chat.send` (`ChatSend`). */
export interface ChatSendBody {
  to: ChatTarget;
  topic?: string | null | undefined;
  content: string;
}

/** The body of `chat.messages` (`ChatMessages`). */
export const ChatMessages = z.object({
  narrow: z.string(),
  anchor: z.string(),
  num: u32(),
});

/** `ChatResponse`: Zulip's status and JSON body, keys sorted as serde_json's map writes them. */
function chatResponse(status: number, body: unknown): Response {
  return replyJson(`{"status":${status},"body":${toJson(body)}}`);
}

/** GET /api/v1/chat-info (`chat.info`). */
async function chatInfo(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  actor.require("chat:read");
  const person = actor.person();
  if (person === undefined) throw OmzError.unauthorized();
  const account = await storage.account(state, person);
  const fromServer = await serverRealmName(state, c.req.raw.signal);
  const stored = await storage.realmName(state);
  const info: ChatInfo = {
    zulip_user_id: account.zulipUserId,
    realm_name: fromServer ?? stored ?? "Workspace",
    email: account.deliveryEmail,
  };
  return replyJson(jsonText(info));
}

/** POST /api/v1/chat-request (`chat.request`). */
async function chatRequest(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const request = await jsonBody(c, ChatRequest);
  const method = request.method;
  if (!isMethod(method)) throw invalidMethod(method);
  const actor = actorOf(c);
  actor.require(permissionFor(method));
  const person = actor.person();
  if (person === undefined) throw OmzError.unauthorized();
  const account = await storage.account(state, person);
  const path = apiPath(request.path);
  const query =
    request.query === undefined || request.query === null
      ? null
      : request.query.startsWith("?")
        ? request.query.slice(1)
        : request.query;
  const builder = (await authenticatedRequest(state, account, method, path, query)).abortOn(c.req.raw.signal);
  const body = request.body;
  let status: number;
  let value: unknown;
  if (body !== undefined && body !== null) {
    const fields = jsonObjectToForm(body);
    [status, value] = fields !== null ? await sendForm(builder, fields) : await sendJson(builder, body);
  } else {
    [status, value] = await jsonResponse(await send(builder));
  }
  return chatResponse(status, value);
}

/** POST /api/v1/chat-send (`chat.send`). */
async function chatSend(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const data = await jsonBody(c, ChatSend);
  const actor = actorOf(c);
  actor.require("chat:write");
  const person = actor.person();
  if (person === undefined) throw OmzError.unauthorized();
  const account = await storage.account(state, person);
  const fields = messageFields(data);
  const request = (await authenticatedRequest(state, account, "POST", "/api/v1/messages", null)).abortOn(c.req.raw.signal);
  const [status, body] = await sendForm(request, fields);
  return chatResponse(status, body);
}

/** POST /api/v1/chat-messages (`chat.messages`). */
async function chatMessages(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const messages = await jsonBody(c, ChatMessages);
  const actor = actorOf(c);
  actor.require("chat:read");
  const person = actor.person();
  if (person === undefined) throw OmzError.unauthorized();
  const account = await storage.account(state, person);
  const request = (await authenticatedRequest(state, account, "GET", "/api/v1/messages", null)).abortOn(c.req.raw.signal);
  request.query([
    ["narrow", messages.narrow],
    ["anchor", messages.anchor],
    ["num_before", String(messages.num)],
    ["num_after", "0"],
  ]);
  const [status, body] = await jsonResponse(await send(request));
  return chatResponse(status, body);
}

/** GET /api/v1/chat-channels (`chat.channels`). */
async function chatChannels(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  actor.require("chat:read");
  const person = actor.person();
  if (person === undefined) throw OmzError.unauthorized();
  const account = await storage.account(state, person);
  const request = (await authenticatedRequest(state, account, "GET", "/api/v1/streams", null)).abortOn(c.req.raw.signal);
  const [status, body] = await jsonResponse(await send(request));
  return chatResponse(status, body);
}

/** ANY /api/v1/chat/{*path}: the caller's Zulip API, streamed both ways. */
async function proxyApi(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const method = c.req.raw.method;
  const actor = actorOf(c);
  actor.require(permissionFor(method));
  const person = actor.person();
  if (person === undefined) throw OmzError.unauthorized();
  const host = hostAlongside(state);
  const account = await storage.account(state, person);
  const path = proxiedPath(rawPath(c.req.url), "/api/v1/chat/", "/api/v1/");
  const query = rawQuery(c.req.url);
  const headers = incomingHeaders(c.req.raw);
  const body = await prepareProxyBody(headers, c.req.raw);
  const builder = (await proxyRequest(state, account, { method, path, query, headers }, host)).abortOn(c.req.raw.signal);
  switch (body.kind) {
    case "form":
      builder.form(body.fields);
      break;
    case "buffered":
      builder.body(body.bytes);
      break;
    case "stream":
      builder.stream(body.body);
      break;
  }
  const response = await send(builder);
  return streamedResponse(ensureUp(response), "preserve");
}

/** GET /chat/user_uploads/{*path} and /chat/user_avatars/{*path}: Zulip media, as the caller. */
async function proxyMedia(state: AppState, c: Context<OmzEnv>): Promise<Response> {
  const actor = actorOf(c);
  actor.require("chat:read");
  const person = actor.person();
  if (person === undefined) throw OmzError.unauthorized();
  const host = hostAlongside(state);
  const account = await storage.account(state, person);
  const path = proxiedMediaPath(rawPath(c.req.url));
  const query = rawQuery(c.req.url);
  const builder = await proxyRequest(
    state,
    account,
    {
      method: "GET",
      path,
      query,
      headers: incomingHeaders(c.req.raw),
    },
    host,
  );
  builder.abortOn(c.req.raw.signal);
  builder.stream(c.req.raw.body ?? emptyStream());
  const response = await send(builder);
  return streamedResponse(ensureUp(response), "rewrite_media");
}

/**
 * Starts reading the external host while the account is read. The proxy awaits it where it builds the request,
 * so an account, path or body error still comes first, as when the host was read there.
 */
function hostAlongside(state: AppState): Promise<string> {
  const host = externalHost(state);
  host.catch(() => undefined);
  return host;
}

async function send(builder: RequestBuilder): Promise<Response> {
  try {
    return await builder.send();
  } catch (error) {
    throw upstream(error);
  }
}

type LocationMode = "preserve" | "rewrite_media";

/** Zulip's answer as it is: status, headers but hop-by-hop ones, and the body streamed. */
export function streamedResponse(response: Response, mode: LocationMode): Response {
  const headers = new Headers();
  for (const [name, value] of response.headers) {
    if (isHopHeader(name)) continue;
    const next = mode === "rewrite_media" && name === "location" ? (rewriteMediaLocation(value) ?? value) : value;
    headers.append(name, next);
  }
  try {
    return new Response(response.body, { status: response.status, headers });
  } catch (error) {
    throw responseError(error);
  }
}

/**
 * The server drops GET and HEAD bodies before the handler receives them.
 * Remove a nonzero Content-Length so Zulip does not wait for a body that cannot arrive.
 */
function incomingHeaders(request: Request): Headers {
  const headers = new Headers(request.headers);
  const length = headers.get("content-length");
  if (request.body === null && length !== null && length.trim() !== "0") headers.delete("content-length");
  return headers;
}

/** A body with no bytes that is still a stream (`Body::wrap_stream` of an empty body). */
function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
}

/** A proxied request body: streamed as it came, or a JSON object turned into Zulip form fields. */
export type ProxyBody =
  | { kind: "stream"; body: ReadableStream<Uint8Array> }
  | { kind: "buffered"; bytes: Uint8Array }
  | { kind: "form"; fields: [string, string][] };

/**
 * The proxy converts JSON objects to Zulip form fields and removes their content headers.
 * Other JSON bodies pass through as bytes. Non-JSON bodies stream unchanged.
 */
export async function prepareProxyBody(headers: Headers, request: Request): Promise<ProxyBody> {
  if (!isJsonContentType(headers.get("content-type"))) {
    return { kind: "stream", body: request.body ?? emptyStream() };
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await request.arrayBuffer());
  } catch (error) {
    throw requestBodyError(error);
  }
  let value: unknown;
  try {
    value = parseJsonBytes(bytes);
  } catch {
    return { kind: "buffered", bytes };
  }
  const fields = jsonObjectToForm(value);
  if (fields === null) return { kind: "buffered", bytes };
  headers.delete("content-type");
  headers.delete("content-length");
  return { kind: "form", fields };
}

/** Whether the media type is exactly `application/json` (parameters allowed, any case). */
export function isJsonContentType(value: string | null): boolean {
  if (value === null || !/^[\t\x20-\x7e]*$/.test(value)) return false;
  const mediaType = value.split(";")[0] ?? "";
  return mediaType.trim().toLowerCase() === "application/json";
}

/** A JSON object as Zulip form fields, sorted by key: strings as they are, anything else as its JSON text. */
export function jsonObjectToForm(value: unknown): [string, string][] | null {
  if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof F64 || JSON.isRawJSON(value)) {
    return null;
  }
  const object = value as Record<string, unknown>;
  return Object.keys(object)
    .toSorted(compareKeys)
    .map((key) => {
      const field = object[key];
      return [key, typeof field === "string" ? field : toJson(field)];
    });
}

/** Zulip's form fields for a [`ChatSendBody`], sorted by key. */
export function messageFields(message: ChatSendBody): [string, string][] {
  const fields = new Map<string, string>();
  fields.set("content", message.content);
  if (message.to.type === "channel") {
    fields.set("type", "stream");
    fields.set("to", message.to.name);
    if (message.topic !== undefined && message.topic !== null) fields.set("topic", message.topic);
  } else {
    fields.set("type", "direct");
    fields.set("to", `[${toJson(message.to.user_id)}]`);
  }
  return [...fields.entries()].toSorted(([a], [b]) => compareKeys(a, b));
}

export function permissionFor(method: string): string {
  switch (method) {
    case "GET":
    case "HEAD":
    case "OPTIONS":
      return "chat:read";
    default:
      return "chat:write";
  }
}

export function apiPath(path: string): string {
  const rest = (path.startsWith("/api/v1/") ? path.slice("/api/v1/".length) : path).replace(/^\/+/, "");
  if (rest === "" || rest.split("/").includes("..")) throw invalidPath();
  return `/api/v1/${rest}`;
}

export function proxiedPath(path: string, prefix: string, upstreamPrefix: string): string {
  if (!path.startsWith(prefix)) throw invalidPath();
  const suffix = path.slice(prefix.length).replace(/^\/+/, "");
  if (suffix === "" || suffix.split("/").includes("..")) throw invalidPath();
  return `${upstreamPrefix}${suffix}`;
}

export function proxiedMediaPath(path: string): string {
  if (path.startsWith("/chat/user_uploads/")) return `/user_uploads/${path.slice("/chat/user_uploads/".length)}`;
  if (path.startsWith("/chat/user_avatars/")) return `/user_avatars/${path.slice("/chat/user_avatars/".length)}`;
  throw invalidPath();
}

/** A Zulip media redirect pointed back at this server's `/chat/…` media routes; `null` leaves it as it is. */
export function rewriteMediaLocation(value: string): string | null {
  // `HeaderValue::to_str`: visible ASCII only.
  if (!/^[\t\x20-\x7e]*$/.test(value)) {
    log.debug("invalid Zulip media redirect", { error: "header value is not visible ASCII" });
    return null;
  }
  const redirect = mediaRedirectPath(value);
  if (redirect === null) return null;
  const [kind, path] = redirect;
  return `/chat/${kind}/${path}`;
}

function mediaRedirectPath(location: string): [string, string] | null {
  for (const kind of ["user_uploads", "user_avatars"]) {
    const marker = `/${kind}/`;
    const at = location.indexOf(marker);
    if (at !== -1) return [kind, location.slice(at + marker.length)];
  }
  return null;
}

/** `Method::from_bytes`: a non-empty HTTP token. */
function isMethod(method: string): boolean {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method);
}

function rawQuery(url: string): string | null {
  const at = url.indexOf("?");
  if (at === -1) return null;
  const hash = url.indexOf("#", at);
  return url.slice(at + 1, hash === -1 ? undefined : hash);
}

function invalidMethod(source: unknown): OmzError {
  log.debug("invalid chat request method", { error: String(source) });
  return OmzError.badRequest("invalid_chat_method", "the chat request method is invalid");
}

function invalidPath(): OmzError {
  return OmzError.badRequest("invalid_chat_path", "the chat request path is invalid");
}

function requestBodyError(source: unknown): OmzError {
  log.debug("chat proxy request body failed", { error: source instanceof Error ? source.message : String(source) });
  return OmzError.badRequest("invalid_chat_body", "the chat request body could not be read");
}

function responseError(source: unknown): OmzError {
  log.debug("chat proxy response failed", { error: source instanceof Error ? source.message : String(source) });
  return OmzError.domain(
    502,
    "chat_proxy_failed",
    "chat response could not be streamed",
    "Check the chat service response and retry.",
  );
}
