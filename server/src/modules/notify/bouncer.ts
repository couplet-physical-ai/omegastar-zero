// Zulip calls this separate listener when it decides a person should receive a push.
// It bypasses the main server layers. Axum extractor rejections use plain text; serde_json sorts keys in JSON responses.

import type { Server } from "bun";
import { type Context, Hono, type Next } from "hono";
import { z } from "zod";

import {
  type AppState,
  formBody,
  i64Exact,
  jsonBody,
  jsonParam,
  logger,
  newId,
  OmzError,
  type OmzEnv,
  parseJson,
  Rejection,
  serde,
  type SocketAddr,
  type Sql,
  settings,
  string,
  value as jsonValueType,
} from "../../core/index.ts";
import { personForChatUser } from "../chat/index.ts";
import { serdeJson } from "./apns.ts";
import { fromBase64, random } from "./crypto.ts";
import { Live, publish } from "./hub.ts";
import { type ChatTarget, Kind, type Notification, newNotification } from "./model.ts";
import { send } from "./send.ts";
import { markRead, Selection, unreadCount } from "./store.ts";

const log = logger("omz_notify::bouncer");

const CREDENTIALS_SETTING = "notify.bouncer";
const RETRY_MS = 15_000;

/** The credentials Zulip presents to the bouncer, as its `zulip_org_id` and `zulip_org_key`. */
const CredentialsSchema = serde(z.object({ org_id: string(), org_key: string() }), { name: "Credentials" });

type Credentials = z.output<typeof CredentialsSchema>;

async function credentials(state: AppState): Promise<Credentials> {
  const pool: Sql = state.db().sql;
  const found = await settings.get(pool, CREDENTIALS_SETTING, CredentialsSchema);
  if (found !== undefined) {
    return found;
  }
  const made: Credentials = {
    org_id: newId(),
    org_key: Buffer.from(random(32)).toString("hex"),
  };
  try {
    await pool.unsafe(
      "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING",
      [CREDENTIALS_SETTING, jsonParam(pool, made)],
    );
  } catch (error) {
    throw OmzError.from(error);
  }
  return (await settings.get(pool, CREDENTIALS_SETTING, CredentialsSchema)) ?? made;
}

/** The host and port of a URL, which `no_proxy` matches. */
export function authority(url: string): string {
  const separator = url.indexOf("://");
  const rest = separator === -1 ? url : url.slice(separator + 3);
  const slash = rest.indexOf("/");
  return slash === -1 ? rest : rest.slice(0, slash);
}

/**
 * Environment for the Zulip container that makes the daemon its push bouncer, at `Config.bouncerUrl()`.
 * Zulip sends its outgoing requests through an egress proxy that refuses private addresses,
 * so `no_proxy` lets the bouncer's host and port, and nothing else, skip it.
 */
export async function zulipEnv(state: AppState): Promise<[string, string][]> {
  const found = await credentials(state);
  const url = state.config().bouncerUrl();
  const bypass = authority(url);
  return [
    ["SETTING_ZULIP_SERVICES_URL", url],
    ["no_proxy", bypass],
    ["NO_PROXY", bypass],
    ["SETTING_ZULIP_SERVICE_PUSH_NOTIFICATIONS", "True"],
    ["SETTING_ZULIP_SERVICE_SUBMIT_USAGE_STATISTICS", "False"],
    ["SECRETS_zulip_org_id", found.org_id],
    ["SECRETS_zulip_org_key", found.org_key],
  ];
}

/**
 * Serves the bouncer on `Config.bouncerListen()` for as long as the server runs (until `signal` aborts).
 * Tests cannot bind the bridge address, so they run [`serveAt`] on loopback instead.
 */
export async function serve(state: AppState, signal?: AbortSignal): Promise<void> {
  const addr = state.config().bouncerListen();
  await serveAt(state, addr, signal);
}

/** Serves the bouncer on `addr`. The bridge appears only once a container runs, so binding is retried. */
export async function serveAt(state: AppState, addr: SocketAddr, signal?: AbortSignal): Promise<void> {
  for (;;) {
    if (signal?.aborted === true) {
      return;
    }
    const server = listen(addr, state);
    if (server !== null) {
      await run(server, signal);
    }
    await sleep(RETRY_MS, signal);
  }
}

function listen(addr: SocketAddr, state: AppState): Server<undefined> | null {
  const app = router(state);
  try {
    const server = Bun.serve({
      hostname: addr.ip,
      port: addr.port,
      // hyper keeps a connection open while a handler works; Bun would close it after 10 idle seconds.
      idleTimeout: 0,
      fetch: (request) => app.fetch(request),
    });
    log.info("serving the chat push bouncer", { addr: addr.toString() });
    return server;
  } catch (error) {
    log.debug("container bridge not up yet", {
      error: error instanceof Error ? error.message : String(error),
      addr: addr.toString(),
    });
    return null;
  }
}

/** Runs until `signal` aborts, as `axum::serve` runs until the task is dropped. */
async function run(server: Server<undefined>, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    if (signal === undefined) {
      return;
    }
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  await server.stop(true);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

type Handler = (c: Context<OmzEnv>, state: AppState) => Promise<Response> | Response;

/** The `remotes/` routes Zulip 11 calls, by path and method. */
const ROUTES: Record<string, { method: "GET" | "POST"; handler: Handler }> = {
  "/api/v1/remotes/server/register": { method: "POST", handler: success },
  "/api/v1/remotes/server/analytics/status": { method: "GET", handler: analyticsStatus },
  "/api/v1/remotes/server/analytics": { method: "POST", handler: analytics },
  "/api/v1/remotes/push/register": { method: "POST", handler: success },
  "/api/v1/remotes/push/unregister": { method: "POST", handler: success },
  "/api/v1/remotes/push/unregister/all": { method: "POST", handler: success },
  "/api/v1/remotes/push/test_notification": { method: "POST", handler: success },
  "/api/v1/remotes/push/notify": { method: "POST", handler: notify },
};

/** The `remotes/` routes Zulip 11 calls, behind its org id and key. */
export function router(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.use("*", (c, next) => authorize(state, c, next));
  app.all("*", async (c) => {
    const route = ROUTES[new URL(c.req.url).pathname];
    if (route === undefined) {
      return unsupported();
    }
    const method = c.req.method;
    const allowed = method === route.method || (route.method === "GET" && method === "HEAD");
    if (!allowed) {
      // axum's `MethodRouter` answers a known path with another method so.
      return new Response(null, {
        status: 405,
        headers: { allow: route.method === "GET" ? "GET,HEAD" : route.method },
      });
    }
    try {
      const response = await route.handler(c, state);
      return method === "HEAD" ? new Response(null, response) : response;
    } catch (error) {
      if (error instanceof Rejection) {
        return error.toPlainResponse();
      }
      throw error;
    }
  });
  return app;
}

/** `Json(value)`: serde_json's bytes, `content-type: application/json`. */
function json(value: unknown, status = 200): Response {
  return new Response(serdeJson(value), { status, headers: { "content-type": "application/json" } });
}

function zulipError(status: number, code: string, message: string): Response {
  return json({ result: "error", msg: message, code }, status);
}

/** The org id and key of a `Basic` authorization header. */
function presented(request: Request): [string, string] | null {
  const header = request.headers.get("authorization");
  if (header === null || !visibleAscii(header) || !header.startsWith("Basic ")) {
    return null;
  }
  const decoded = fromBase64(header.slice("Basic ".length));
  if (decoded === null) {
    return null;
  }
  let pair: string;
  try {
    pair = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(decoded);
  } catch {
    return null;
  }
  const colon = pair.indexOf(":");
  if (colon === -1) {
    return null;
  }
  return [pair.slice(0, colon), pair.slice(colon + 1)];
}

/** `HeaderValue::to_str`: visible ASCII and tabs only. */
function visibleAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || code >= 0x7f) {
      return false;
    }
  }
  return true;
}

async function authorize(state: AppState, c: Context<OmzEnv>, next: Next): Promise<Response | undefined> {
  let expected: Credentials;
  try {
    expected = await credentials(state);
  } catch (error) {
    return OmzError.from(error).toResponse();
  }
  const found = presented(c.req.raw);
  if (found !== null && found[0] === expected.org_id && found[1] === expected.org_key) {
    await next();
    return undefined;
  }
  return zulipError(401, "INVALID_ZULIP_SERVER", "Invalid server credentials");
}

function unsupported(): Response {
  return zulipError(400, "BAD_REQUEST", "This push bouncer does not offer that endpoint");
}

function success(): Response {
  return json({ result: "success", msg: "" });
}

const I32_MAX = 2_147_483_647;

/** Zulip uploads only rows newer than these ids; the bouncer keeps no statistics, so it asks for none. */
function analyticsStatus(): Response {
  return json({
    result: "success",
    msg: "",
    last_realm_count_id: I32_MAX,
    last_installation_count_id: I32_MAX,
    last_realmauditlog_id: I32_MAX,
  });
}

/** `Form<Vec<(String, String)>>`: every pair of the body, in order. */
const FormPairs = z.array(z.tuple([string(), string()]));

/** Tells Zulip every realm it reports can push. */
async function analytics(c: Context<OmzEnv>): Promise<Response> {
  const form = await formBody(c, FormPairs);
  let realms: unknown[] = [];
  const found = form.find(([name]) => name === "realms");
  if (found !== undefined) {
    try {
      const parsed = parseJson(found[1]);
      realms = Array.isArray(parsed) ? parsed : [];
    } catch {
      realms = [];
    }
  }
  const canPush: Record<string, unknown> = {};
  for (const realm of realms) {
    if (realm !== null && typeof realm === "object" && !Array.isArray(realm)) {
      const uuid = (realm as Record<string, unknown>).uuid;
      if (typeof uuid === "string") {
        canPush[uuid] = { can_push: true, expected_end_timestamp: null };
      }
    }
  }
  return json({ result: "success", msg: "", realms: canPush });
}

/**
 * `NotifyRequest` requires an exact `i64` `user_id`; serde defaults the other fields.
 * The payload fields are `serde_json::Value`s.
 */
const NotifyRequestSchema = serde(
  z.object({
    user_id: i64Exact(),
    apns_payload: serde(jsonValueType(), { default: true }),
    gcm_payload: serde(jsonValueType(), { default: true }),
    apple_devices: serde(z.array(string()), { default: true }),
    android_devices: serde(z.array(string()), { default: true }),
  }),
  { name: "NotifyRequest" },
);

type NotifyRequest = z.output<typeof NotifyRequestSchema>;

async function notify(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const request: NotifyRequest = await jsonBody(c, NotifyRequestSchema);
  const reply = json({
    result: "success",
    msg: "",
    total_android_devices: request.android_devices.length,
    total_apple_devices: request.apple_devices.length,
    deleted_devices: { android_devices: [], apple_devices: [] },
    realm: { can_push: true, expected_end_timestamp: null },
  });
  try {
    await deliver(state, request);
  } catch (error) {
    log.warn("cannot deliver a chat notification", {
      error: error instanceof Error ? error.message : String(error),
      zulip_user: request.user_id,
    });
  }
  return reply;
}

async function deliver(state: AppState, request: NotifyRequest): Promise<void> {
  const parsed = parse(request.apns_payload ?? null, request.gcm_payload ?? null);
  const person = await personForChatUser(state, request.user_id);
  if (person !== null) {
    await dispatch(state, person, parsed);
  } else {
    log.debug("chat notification for nobody we know", { zulip_user: request.user_id });
  }
}

async function dispatch(state: AppState, person: string, parsed: Parsed): Promise<void> {
  switch (parsed.type) {
    case "message":
      await notifyPerson(state, person, parsed.message);
      return;
    case "read":
      await readElsewhere(state, person, parsed.ids);
      return;
    case "unknown":
      log.debug("chat push payload not understood", { person });
      return;
  }
}

async function notifyPerson(state: AppState, person: string, message: Message): Promise<void> {
  const actor = await personForChatUser(state, message.sender_id);
  const notification: Notification = { ...message.notification, actor };
  await send(state, person, notification);
}

async function readElsewhere(state: AppState, person: string, messageIds: bigint[]): Promise<void> {
  const pool = state.db().sql;
  if ((await markRead(pool, person, Selection.ChatMessages(messageIds))) > 0) {
    publish(person, Live.Unread(await unreadCount(pool, person)));
  }
}

/** A chat message notification built from Zulip's push payloads. Every id is a Rust `i64`, exact (`bigint`). */
export interface Message {
  notification: Notification;
  sender_id: bigint;
}

export type Parsed =
  | { type: "message"; message: Message }
  /** Messages read elsewhere, whose notifications should go away. */
  | { type: "read"; ids: bigint[] }
  | { type: "unknown" };

/** `Parsed::Message(..)`, `Parsed::Read(..)` and `Parsed::Unknown`, spelled as in the Rust code. */
export const Parsed = {
  Message: (message: Message): Parsed => ({ type: "message", message }),
  Read: (messageIds: bigint[]): Parsed => ({ type: "read", ids: messageIds }),
  Unknown: { type: "unknown" } as Parsed,
} as const;

/** `Value::get(key)`: a member of a JSON object, `undefined` for anything else. */
function get(value: unknown, key: string): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)) {
    return (value as Record<string, unknown>)[key];
  }
  return undefined;
}

/** `Value::pointer`: object members by key, array items by a canonical index. */
function pointer(value: unknown, ...tokens: string[]): unknown {
  let current = value;
  for (const token of tokens) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) {
        return undefined;
      }
      current = current[Number(token)];
    } else {
      current = get(current, token);
    }
    if (current === undefined) {
      return undefined;
    }
  }
  return current;
}

/**
 * `Value::as_i64` accepts exact integers within the `i64` range.
 * Fractions and exponents become `f64` in serde_json; core's `parseJson` marks them as `F64`.
 * Integers above 2^53 arrive as raw JSON text.
 */
function asI64(value: unknown): bigint | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= -(2 ** 63) && value < 2 ** 63 ? BigInt(value) : null;
  }
  if (value !== null && typeof value === "object" && JSON.isRawJSON(value)) {
    return parseI64(JSON.stringify(value));
  }
  return null;
}

function text(value: unknown, key: string): string {
  const found = get(value, key);
  return typeof found === "string" ? found : "";
}

/** The ids of a comma-separated list; what does not parse as an `i64` is left out. */
function ids(list: string): bigint[] {
  const out: bigint[] = [];
  for (const piece of list.split(",")) {
    const id = parseI64(piece.trim());
    if (id !== null) {
      out.push(id);
    }
  }
  return out;
}

/** `str::parse::<i64>()`. */
function parseI64(textValue: string): bigint | null {
  if (!/^[+-]?[0-9]+$/.test(textValue)) {
    return null;
  }
  const big = BigInt(textValue);
  if (big < -9_223_372_036_854_775_808n || big > 9_223_372_036_854_775_807n) {
    return null;
  }
  return big;
}

/** Reads Zulip's legacy APNs and FCM payloads into our notification. */
export function parse(apns: unknown, gcm: unknown): Parsed {
  const zulip = pointer(apns, "custom", "zulip");
  if (zulip === undefined) {
    return Parsed.Unknown;
  }
  if (text(zulip, "event") === "remove") {
    return Parsed.Read(ids(text(zulip, "zulip_message_ids")));
  }
  const senderId = asI64(get(zulip, "sender_id"));
  const messageId = asI64(pointer(zulip, "message_ids", "0"));
  if (senderId === null || messageId === null) {
    return Parsed.Unknown;
  }
  const alert = get(apns, "alert") ?? null;
  const message: Content = {
    sender: or(text(gcm, "sender_full_name"), text(alert, "title")),
    body: or(text(gcm, "content"), text(alert, "body")),
    sender_id: senderId,
  };
  let base: Notification;
  switch (text(zulip, "recipient_type")) {
    case "stream":
      base = streamMessage(zulip, alert, message);
      break;
    case "private":
      base = directMessage(zulip, alert, message);
      break;
    default:
      return Parsed.Unknown;
  }
  return Parsed.Message({
    notification: { ...base, data: { message_id: messageId, sender_id: senderId } },
    sender_id: senderId,
  });
}

interface Content {
  sender: string;
  body: string;
  sender_id: bigint;
}

function or(first: string, fallback: string): string {
  return first === "" ? fallback : first;
}

/** What `encodeURIComponent` leaves alone, so topic links match the app's own routes. */
function encodeComponent(value: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    out += /[A-Za-z0-9\-_.!~*'()]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** Zulip's subtitle names a mention ("Mara mentioned you:"); other stream pushes are followed topics. */
function streamMessage(zulip: unknown, alert: unknown, message: Content): Notification {
  const streamId = asI64(get(zulip, "stream_id")) ?? 0n;
  const topic = text(zulip, "topic");
  const mention = text(alert, "subtitle").includes(" mentioned ") || get(zulip, "mentioned_user_group_id") !== undefined;
  const kind = mention ? Kind.ChatMention : Kind.ChatFollowed;
  const url = `/chat/channel/${streamId}/topic/${encodeComponent(topic)}`;
  const chat: ChatTarget = { type: "stream", stream_id: streamId, topic };
  return {
    ...newNotification(kind, message.sender, message.body, url),
    subtitle: `#${text(zulip, "stream")} > ${topic}`,
    thread: `chat:stream:${streamId}:${topic}`,
    chat,
  };
}

/** The app's direct message routes name the other people, by chat user id, in ascending order. */
function directMessage(zulip: unknown, alert: unknown, message: Content): Notification {
  const own = asI64(get(zulip, "user_id"));
  const list = get(zulip, "pm_users");
  const peers =
    typeof list === "string" ? ids(list).filter((id) => own === null || id !== own) : [message.sender_id];
  peers.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const joined = peers.map((id) => String(id)).join(",");
  const chat: ChatTarget = {
    type: "private",
    recipients: [text(zulip, "sender_email")],
    user_ids: peers,
  };
  return {
    ...newNotification(Kind.ChatDirect, message.sender, message.body, `/chat/dm/${joined}`),
    subtitle: peers.length > 1 ? text(alert, "title") : null,
    thread: `chat:dm:${joined}`,
    chat,
  };
}
