import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  type Actor,
  actorOf,
  type AppState,
  audit,
  bool,
  json,
  jsonBody,
  jsonText,
  ListQuery,
  OmzError,
  type OmzEnv,
  pathUuid,
  queryParams,
  serde,
  settings,
  string,
  uuid,
} from "../../core/index.ts";
import * as apns from "./apns.ts";
import { follow } from "./chat.ts";
import * as crypto from "./crypto.ts";
import { Live, publish, subscribe } from "./hub.ts";
import {
  type Device,
  EnvironmentSchema,
  type InboxItem,
  InboxQuerySchema,
  Kind,
  PlatformSchema,
  PreferencesSchema,
  newNotification,
  preferencesJson,
  preferencesOf,
} from "./model.ts";
import { check } from "./quiet.ts";
import { type DeviceResult, push, record } from "./send.ts";
import { sendTo } from "./service.ts";
import * as store from "./store.ts";

type Ctx = Context<OmzEnv>;

export const READ = "notify:read";
export const WRITE = "notify:write";
export const ADMIN = "notify:admin";
const TOKEN_LIMIT = 200;
/** axum's `KeepAlive::default()`: a `:` comment after 15 s without an event. */
const KEEP_ALIVE_MS = 15_000;
const KEEP_ALIVE = ":\n\n";

/** The routes; a known path with another method answers 405 with `Allow` in the server's router, as axum's. */
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.post("/api/v1/notify/devices", (c) => registerDevice(c, state));
  app.get("/api/v1/notify/devices", (c) => listDevices(c, state));
  app.delete("/api/v1/notify/devices/:id", (c) => removeDevice(c, state));
  app.get("/api/v1/notify/inbox", (c) => inbox(c, state));
  app.post("/api/v1/notify/inbox/read", (c) => markRead(c, state));
  app.get("/api/v1/notify/events", (c) => events(c, state));
  app.get("/api/v1/notify/preferences", (c) => getPreferences(c, state));
  app.put("/api/v1/notify/preferences", (c) => setPreferences(c, state));
  app.get("/api/v1/notify/apns", (c) => getApns(c, state));
  app.put("/api/v1/notify/apns", (c) => setApns(c, state));
  app.delete("/api/v1/notify/apns", (c) => clearApns(c, state));
  app.post("/api/v1/notify/test", (c) => test(c, state));
  app.post("/api/v1/notify/send", (c) => sendTo(c, state));
  return app;
}

function person(actor: Actor, permission: string): string {
  actor.require(permission);
  const id = actor.person();
  if (id === undefined) {
    throw OmzError.unauthorized();
  }
  return id;
}

/** A `.p8` key that does not read, as a failure of the body field `key_p8`. */
function keyField(error: unknown): unknown {
  if (error instanceof OmzError && error.kind === "domain" && error.code === "invalid_apns_key") {
    return OmzError.field(
      "invalid_apns_key",
      "key_p8",
      "Paste the whole AuthKey .p8 file, including the BEGIN and END lines",
    );
  }
  return error;
}

function badRequest(code: string, message: string): OmzError {
  return OmzError.badRequest(code, message);
}

/** `RegisterDevice`: `#[serde(deny_unknown_fields)]`. */
export const RegisterDeviceSchema = serde(
  z.strictObject({
    platform: PlatformSchema,
    token: string().describe("The APNs device token in hex."),
    bundle_id: string().describe("The app's bundle id, used as the APNs topic."),
    environment: EnvironmentSchema,
    name: string().nullish().describe('A name to tell devices apart, such as "Ada\'s iPhone".'),
  }),
  { name: "RegisterDevice" },
);

type RegisterDevice = z.output<typeof RegisterDeviceSchema>;

/** `RegisterDevice::parse`. */
function parseRegisterDevice(input: RegisterDevice): store.NewDevice {
  const token = input.token.trim().replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  const hex =
    token !== "" && Buffer.byteLength(token, "utf8") <= TOKEN_LIMIT && /^[0-9a-fA-F]*$/.test(token);
  if (!hex) {
    throw OmzError.field("invalid_device_token", "token", "Use the APNs device token in hex");
  }
  const bundleId = input.bundle_id.trim();
  if (bundleId === "") {
    throw OmzError.field("invalid_bundle_id", "bundle_id", "A bundle id is required");
  }
  const name = input.name === null || input.name === undefined ? null : input.name.trim();
  return {
    token,
    bundle_id: bundleId,
    environment: input.environment,
    name: name === "" ? null : name,
  };
}

/** POST /api/v1/notify/devices, `notify.device_register`. */
async function registerDevice(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const input = await jsonBody(c, RegisterDeviceSchema);
  const id = person(actor, WRITE);
  const created = parseRegisterDevice(input);
  const device = await store.upsertDevice(state.db().sql, id, created);
  follow(state, id);
  return json(c, device);
}

export interface DeviceList {
  items: Device[];
  next_cursor: string | null;
}

/** GET /api/v1/notify/devices, `notify.device_list`. */
async function listDevices(c: Ctx, state: AppState): Promise<Response> {
  const id = person(actorOf(c), READ);
  const list: DeviceList = { items: await store.devices(state.db().sql, id), next_cursor: null };
  return json(c, list);
}

/** DELETE /api/v1/notify/devices/{id}, `notify.device_remove`. */
async function removeDevice(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const device = pathUuid(c, "id");
  const id = person(actor, WRITE);
  if (await store.deleteDevice(state.db().sql, id, device)) {
    return new Response(null, { status: 204 });
  }
  throw OmzError.notFound("device");
}

export interface InboxPage {
  items: InboxItem[];
  next_cursor: string | null;
  unread_count: number;
}

/** GET /api/v1/notify/inbox, `notify.inbox`. */
async function inbox(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const query = queryParams(c, InboxQuerySchema);
  const id = person(actor, READ);
  const pool = state.db().sql;
  const filter = query.unread === true ? store.Filter.Unread : store.Filter.All;
  const list = new ListQuery({ limit: query.limit ?? undefined, cursor: query.cursor ?? undefined });
  const page = await store.inbox(pool, id, filter, list);
  const answer: InboxPage = {
    items: page.items,
    next_cursor: page.next_cursor,
    unread_count: await store.unreadCount(pool, id),
  };
  return json(c, answer);
}

/** `ReadInput`: `#[serde(deny_unknown_fields)]`. */
export const ReadInputSchema = serde(
  z.strictObject({
    ids: z.array(uuid()).nullish().describe("Notifications to mark read."),
    // `#[serde(default)]`.
    all: bool().default(false).describe("Mark every notification read."),
  }),
  { name: "ReadInput" },
);

export interface Unread {
  unread_count: number;
}

/** POST /api/v1/notify/inbox/read, `notify.inbox_read`. */
async function markRead(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const input = await jsonBody(c, ReadInputSchema);
  const id = person(actor, WRITE);
  let selection: store.Selection;
  if (input.all) {
    selection = store.Selection.All;
  } else if (input.ids !== null && input.ids !== undefined) {
    selection = store.Selection.Ids(input.ids);
  } else {
    throw badRequest("nothing_to_mark", "send ids or all: true");
  }
  const pool = state.db().sql;
  await store.markRead(pool, id, selection);
  const unreadCount = await store.unreadCount(pool, id);
  publish(id, Live.Unread(unreadCount));
  const answer: Unread = { unread_count: unreadCount };
  return json(c, answer);
}

/** One server-sent event as axum writes it: `event:` line, `data:` line, blank line. */
export function event(live: Live): string {
  switch (live.type) {
    case "notification":
      return `event: notification\ndata: ${jsonText(live.item)}\n\n`;
    case "unread":
      return `event: unread\ndata: ${jsonText({ unread_count: live.count })}\n\n`;
  }
}

/** GET /api/v1/notify/events, `notify.events`: the unread count first, then every change; `:` keep-alives. */
async function events(c: Ctx, state: AppState): Promise<Response> {
  const id = person(actorOf(c), READ);
  const receiver = subscribe(id);
  let unread: number;
  try {
    unread = await store.unreadCount(state.db().sql, id);
  } catch (error) {
    receiver.close();
    throw error;
  }
  follow(state, id);
  const headers = { "content-type": "text/event-stream", "cache-control": "no-cache" };
  if (c.req.method === "HEAD") {
    // For HEAD, axum drops the body and subscription. Hono would keep an unread stream open.
    receiver.close();
    return new Response(null, { status: 200, headers });
  }
  const encoder = new TextEncoder();
  let first = true;
  let pending: Promise<Live | null> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (first) {
          first = false;
          controller.enqueue(encoder.encode(event(Live.Unread(unread))));
          return;
        }
        pending ??= receiver.recv();
        const tick = new Promise<"tick">((resolve) => {
          timer = setTimeout(() => resolve("tick"), KEEP_ALIVE_MS);
        });
        const next = await Promise.race([pending, tick]);
        clearTimeout(timer);
        if (next === "tick") {
          controller.enqueue(encoder.encode(KEEP_ALIVE));
          return;
        }
        pending = null;
        if (next === null) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(event(next)));
      },
      cancel() {
        clearTimeout(timer);
        receiver.close();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: 200, headers });
}

/** GET /api/v1/notify/preferences, `notify.preferences_get`. */
async function getPreferences(c: Ctx, state: AppState): Promise<Response> {
  const id = person(actorOf(c), READ);
  return json(c, preferencesJson(await store.preferences(state.db().sql, id)));
}

/** PUT /api/v1/notify/preferences, `notify.preferences_set`. */
async function setPreferences(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const chosen = preferencesOf(await jsonBody(c, PreferencesSchema));
  const id = person(actor, WRITE);
  if (chosen.quiet_hours !== undefined) {
    check(chosen.quiet_hours);
  }
  await store.setPreferences(state.db().sql, id, chosen);
  return json(c, preferencesJson(chosen));
}

/** GET /api/v1/notify/apns, `notify.apns_get`. */
async function getApns(c: Ctx, state: AppState): Promise<Response> {
  actorOf(c).require(ADMIN);
  return json(c, apns.view(await apns.stored(state.db().sql)));
}

/** `ApnsInput`: `#[serde(deny_unknown_fields)]`. */
export const ApnsInputSchema = serde(
  z.strictObject({
    team_id: string().describe("The 10-character Apple developer team id."),
    key_id: string().describe("The id of the APNs auth key."),
    bundle_id: string().describe("The app's bundle id."),
    environment: EnvironmentSchema,
    key_p8: string().nullish().describe("The `.p8` key file as PEM text; leave out to keep the stored key."),
  }),
  { name: "ApnsInput" },
);

/** PUT /api/v1/notify/apns, `notify.apns_set`. */
async function setApns(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const input = await jsonBody(c, ApnsInputSchema);
  actor.require(ADMIN);
  const pool = state.db().sql;
  const teamId = input.team_id.trim();
  const keyId = input.key_id.trim();
  for (const [field, value, message] of [
    ["team_id", teamId, "A team id is required"],
    ["key_id", keyId, "A key id is required"],
  ] as const) {
    if (value === "") {
      throw OmzError.field("invalid_apns_setup", field, message);
    }
  }
  let key: string | null;
  const pem = input.key_p8;
  if (pem !== null && pem !== undefined) {
    try {
      await apns.Signer.load(teamId, keyId, pem);
    } catch (error) {
      throw keyField(error);
    }
    key = await crypto.seal(pool, new TextEncoder().encode(pem));
  } else {
    key = (await apns.stored(pool)).key;
  }
  const stored: apns.Stored = {
    team_id: teamId,
    key_id: keyId,
    bundle_id: input.bundle_id.trim(),
    environment: input.environment,
    key,
  };
  const view = apns.view(stored);
  await pool.begin(async (tx) => {
    await settings.set(tx, apns.CONFIG_SETTING, stored);
    await audit.record(tx, actor, "notify.apns_set", "notify.apns", view);
  });
  return json(c, view);
}

/** DELETE /api/v1/notify/apns, `notify.apns_clear`. */
async function clearApns(c: Ctx, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  await state.db().sql.begin(async (tx) => {
    await tx.unsafe("DELETE FROM omz.settings WHERE key = $1", [apns.CONFIG_SETTING]);
    await audit.record(tx, actor, "notify.apns_clear", "notify.apns", {});
  });
  return new Response(null, { status: 204 });
}

export interface TestResult {
  /** The test notification's inbox id. */
  inbox_id: string;
  /** One entry per registered device; empty when you have none. */
  devices: DeviceResult[];
}

/** POST /api/v1/notify/test, `notify.test`. */
async function test(c: Ctx, state: AppState): Promise<Response> {
  const id = person(actorOf(c), WRITE);
  const notification = newNotification(
    Kind.Test,
    "Test notification",
    "Notifications reach this device.",
    "/notifications",
  );
  const [item, unread] = await record(state, id, notification);
  const devices = await push(state, id, item.id, notification, unread);
  const answer: TestResult = { inbox_id: item.id, devices };
  return json(c, answer);
}
