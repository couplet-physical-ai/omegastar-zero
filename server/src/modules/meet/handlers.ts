// The `meet.*` operations, the token hook Jitsi's log-in button calls and the `/meet/<room>` links.

import { randomBytes } from "node:crypto";

import { type Context, Hono } from "hono";
import { z } from "zod";

import {
  type Actor,
  actorOf,
  type AppState,
  audit,
  datetime,
  jsonBody,
  jsonResponse,
  ListQuery,
  logger,
  OmzError,
  type OmzEnv,
  Page,
  parseUuid,
  pathParam,
  pathUuid,
  queryParams,
  nowNanos,
  nowTimestamp,
  timestampFromNanos,
  timestampMicros,
  timestampNanos,
  toDbPrecision,
  uuid,
} from "../../core/index.ts";
import { post } from "../chat/index.ts";
import { Kind, nameOf, Notification, personByEmail, send } from "../notify/index.ts";
import { running } from "../setup/index.ts";
import { MeetError, toCore } from "./error.ts";
import * as firewall from "./firewall.ts";
import * as live from "./live.ts";
import {
  AuthQuery,
  EnableRequest,
  InviteRequest,
  type Invited,
  type JoinLink,
  ListParams,
  type MeetStatus,
  type Room,
  RoomCreate,
  type RoomCreated,
  type RoomFilter,
  type RoomPage,
  RoomStatus,
  RoomUpdate,
  ServiceState,
} from "./model.ts";
import { COLIBRI, JICOFO, MEDIA_PORT, WEB } from "./pod.ts";
import { Secrets } from "./secrets.ts";
import * as service from "./service.ts";
import { endpoint, type Saved } from "./service.ts";
import * as store from "./store.ts";
import type { RoomRow, When } from "./store.ts";
import { type Caller, Claims, LIFETIME, MAX_ROOM, Role, signToken, validRoom } from "./token.ts";

const log = logger("omz_meet");

const READ = "meet:read";
const WRITE = "meet:write";
const ADMIN = "meet:admin";
const MAX_TITLE = 200;
/** The page that signs people in and then opens a meeting. */
const JOIN_PAGE = "/meetings?join=";

type C = Context<OmzEnv>;

/** Runs a handler; a `MeetError` or `SetupError` it throws becomes the core error Rust's `?` made of it. */
function handle(run: (c: C) => Promise<Response>): (c: C) => Promise<Response> {
  return async (c) => {
    try {
      return await run(c);
    } catch (error) {
      throw toCore(error);
    }
  };
}

export function routes(state: AppState): Hono<OmzEnv> {
  service.register();
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/meet/rooms", handle((c) => listRooms(state, c)));
  app.post("/api/v1/meet/rooms", handle((c) => createRoom(state, c)));
  app.get("/api/v1/meet/rooms/:id", handle((c) => getRoom(state, c)));
  app.patch("/api/v1/meet/rooms/:id", handle((c) => updateRoom(state, c)));
  app.delete("/api/v1/meet/rooms/:id", handle((c) => deleteRoom(state, c)));
  app.post("/api/v1/meet/rooms/:id/join", handle((c) => join(state, c)));
  app.post("/api/v1/meet/rooms/:id/invite", handle((c) => invite(state, c)));
  app.get("/api/v1/meet/status", handle((c) => status(state, c)));
  app.post("/api/v1/meet/enable", handle((c) => enable(state, c)));
  app.post("/api/v1/meet/disable", handle((c) => disable(state, c)));
  app.get("/api/v1/meet/auth", handle((c) => auth(state, c)));
  app.get("/meet/:room", handle((c) => link(state, c)));
  return app;
}

function invalid(code: string, message: string): OmzError {
  return OmzError.badRequest(code, message);
}

function notFound(): OmzError {
  return OmzError.notFound("meeting");
}

function linkOf(domain: string, slug: string): string {
  return `https://${domain}/meet/${slug}`;
}

function roomUrl(domain: string, slug: string): string {
  return `https://meet.${domain}/${slug}`;
}

/** `axum::response::Redirect::to`: 303 See Other with `Location` and an empty body. */
function redirect(to: string): Response {
  return new Response(null, { status: 303, headers: { location: to } });
}

/** `Json(value)` with a status, serialized as serde_json writes it. */
function json(value: unknown, statusCode = 200): Response {
  return jsonResponse(value, statusCode);
}

/** Where a room is in its life at `now` (chrono text). */
export function roomStatus(row: RoomRow, now: string, participants: number | null): RoomStatus {
  const at = timestampMicros(now);
  if (participants !== null && participants > 0) {
    return RoomStatus.Live;
  }
  if (row.ends_at !== null && timestampMicros(row.ends_at) <= at) {
    return RoomStatus.Ended;
  }
  if (row.starts_at !== null && timestampMicros(row.starts_at) > at) {
    return RoomStatus.Scheduled;
  }
  return RoomStatus.Open;
}

function view(row: RoomRow, domain: string | null, rooms: Map<string, number> | null, now: string): Room {
  const participants = rooms === null ? null : (rooms.get(row.slug) ?? 0);
  const state = roomStatus(row, now, participants);
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    created_by: row.created_by,
    guests_allowed: row.guests_allowed,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    link: domain === null ? null : linkOf(domain, row.slug),
    participants,
    status: state,
  };
}

/** Rust's `char::is_whitespace` (Unicode `White_Space`), which `str::trim` strips. */
const RUST_TRIM =
  /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;

/** The title trimmed, when it is 1 to 200 characters. */
export function title(text: string): string {
  const trimmed = text.replace(RUST_TRIM, "");
  if (trimmed === "" || [...trimmed].length > MAX_TITLE) {
    throw OmzError.field("invalid_title", "title", "Use 1 to 200 characters");
  }
  return trimmed;
}

/** A room name made from `title`, ending in `suffix` so two meetings with one title differ. */
export function slugFrom(text: string, suffix: string): string {
  let words = "";
  for (const char of text) {
    for (const c of char.toLowerCase()) {
      if ((c >= "a" && c <= "z") || (c >= "0" && c <= "9")) {
        words += c;
      } else if (words !== "" && !words.endsWith("-")) {
        words += "-";
      }
    }
  }
  const roomForWords = Math.max(0, MAX_ROOM - (Buffer.byteLength(suffix, "utf8") + 1));
  words = words.slice(0, roomForWords);
  while (words.endsWith("-")) {
    words = words.slice(0, -1);
  }
  return words === "" ? suffix : `${words}-${suffix}`;
}

function randomSuffix(): string {
  let bytes: Buffer;
  try {
    bytes = randomBytes(3);
  } catch (error) {
    throw MeetError.random(error);
  }
  return bytes.toString("hex");
}

/** A `DateTime<Utc>` as sqlx binds it: whole microseconds, truncated. */
function dbTime(at: string | null): string | null {
  return at === null ? null : toDbPrecision(at);
}

function checkTimes(startsAt: string | null, endsAt: string | null): void {
  if (startsAt !== null && endsAt !== null && timestampNanos(endsAt) <= timestampNanos(startsAt)) {
    throw OmzError.field("invalid_schedule", "ends_at", "End after the start");
  }
}

/** The person a token names: the signed-in user, or the owner of the API key. */
async function caller(state: AppState, actor: Actor): Promise<Caller> {
  const id = actor.person();
  if (id === undefined) {
    throw invalid("person_required", "a meeting link names a person: sign in, or use a personal API key");
  }
  let email: string;
  if (actor.data.kind === "user") {
    email = actor.data.email;
  } else {
    try {
      email = (await state.membership(id)).email;
    } catch {
      email = "";
    }
  }
  const name = await nameOf(state, id);
  return { id, name, email };
}

async function domainOn(state: AppState): Promise<string> {
  const found = (await service.saved(state)).domain;
  if (found === null) {
    throw MeetError.noDomain();
  }
  return found;
}

/** Participants per room, while meetings are on and Jicofo answers. */
async function liveRooms(state: AppState, domain: string | null): Promise<Map<string, number> | null> {
  if (domain === null) {
    return null;
  }
  const jicofo = endpoint(await service.endpoints(state), JICOFO);
  if (jicofo === null) {
    return null;
  }
  const debug = await live.fetch(state.http(), jicofo, "/debug?full=true");
  if (debug === undefined) {
    return null;
  }
  return live.conferences(debug);
}

/** Whether `actor` may change `row`: they made it, or they administer meetings. */
function mayChange(actor: Actor, row: RoomRow): void {
  if (actor.person() === row.created_by || actor.can(ADMIN)) {
    return;
  }
  throw OmzError.forbidden(ADMIN);
}

/**
 * A signed link into `room` for the caller. A deleted room's name refuses; a name with no record,
 * such as a call from chat's video button, makes the caller a moderator.
 */
async function mint(state: AppState, actor: Actor, domain: string, room: string): Promise<JoinLink> {
  const named = await store.named(state.db().sql, room);
  let moderator: Role;
  switch (named.kind) {
    case "Room":
      moderator =
        actor.person() === named.room.created_by || actor.can(ADMIN) ? Role.Moderator : Role.Member;
      break;
    case "Unknown":
      moderator = Role.Moderator;
      break;
    case "Deleted":
      throw OmzError.domain(410, "meeting_deleted", "this meeting was deleted", "Ask whoever invited you for a new link.");
  }
  const who = await caller(state, actor);
  const secrets = Secrets.loadOrCreate(state.config().dataDir);
  const issued = nowNanos();
  // `DateTime::timestamp`: whole seconds, rounded down.
  const seconds = Number(issued / 1_000_000_000n) - (issued % 1_000_000_000n < 0n ? 1 : 0);
  const claims = Claims.new(who, room, moderator, seconds);
  let token: string;
  try {
    token = await signToken(claims, secrets.jwt);
  } catch (error) {
    throw MeetError.from(error);
  }
  return {
    url: `${roomUrl(domain, room)}?jwt=${token}`,
    room,
    moderator: moderator === Role.Moderator,
    expires_at: timestampFromNanos(issued + BigInt(LIFETIME) * 1_000_000_000n),
  };
}

/** Posts the room's link to a chat channel as `person`; whether it got there. Null without `chat_channel`. */
async function postLink(
  state: AppState,
  person: string,
  row: RoomRow,
  domain: string | null,
  body: RoomCreate,
  signal: AbortSignal,
): Promise<boolean | null> {
  const channel = body.chat_channel ?? null;
  if (channel === null) {
    return null;
  }
  if (domain === null) {
    return false;
  }
  const topic = body.chat_topic ?? row.title;
  const text = `Meeting: [${row.title}](${linkOf(domain, row.slug)})`;
  try {
    await post(state, person, channel, topic, text, signal);
    return true;
  } catch (error) {
    log.warn("cannot post the meeting link", {
      error: error instanceof Error ? error.message : String(error),
      channel,
    });
    return false;
  }
}

/** The keyset key of a cursor, `(DateTime<Utc>, Uuid)`, as serde reads the JSON array. */
const CURSOR_KEY = z.tuple([datetime(), uuid()]);

function whenOf(filter: RoomFilter): When {
  switch (filter) {
    case "live":
      return "live";
    case "scheduled":
      return "scheduled";
    case "ended":
      return "ended";
  }
}

/** `meet.rooms_list`: rooms everyone here can see, newest first. `status=live` lists rooms with people in them now. */
async function listRooms(state: AppState, c: C): Promise<Response> {
  const params = queryParams(c, ListParams);
  const actor = actorOf(c);
  actor.require(READ);
  const query = new ListQuery({ limit: params.limit ?? undefined, cursor: params.cursor ?? undefined });
  const domain = (await service.saved(state)).domain;
  const rooms = await liveRooms(state, domain);
  const when = params.status == null ? null : whenOf(params.status);
  const at = nowTimestamp();
  const filter: store.Filter = {
    when,
    now: toDbPrecision(at),
    live: rooms === null ? [] : [...rooms].filter(([, count]) => count > 0).map(([name]) => name),
    after: query.cursorKey(CURSOR_KEY) ?? null,
    fetch: query.fetch(),
  };
  const rows = await store.list(state.db().sql, filter);
  const page = Page.fromRows(rows, query, (row) => [row.created_at, row.id]);
  const body: RoomPage = {
    items: page.items.map((row) => view(row, domain, rooms, at)),
    next_cursor: page.next_cursor,
  };
  return json(body);
}

/** `meet.rooms_create`: the call itself starts when the first signed-in person joins. */
async function createRoom(state: AppState, c: C): Promise<Response> {
  const body = await jsonBody(c, RoomCreate);
  const actor = actorOf(c);
  actor.require(WRITE);
  const person = (await caller(state, actor)).id;
  const named = title(body.title);
  let slug: string;
  const given = body.slug ?? null;
  if (given !== null && validRoom(given)) {
    slug = given;
  } else if (given !== null) {
    throw OmzError.field("invalid_slug", "slug", "Use 1 to 64 lowercase letters, digits, - and _");
  } else {
    slug = slugFrom(named, randomSuffix());
  }
  const startsAt = body.starts_at ?? null;
  const endsAt = body.ends_at ?? null;
  checkTimes(startsAt, endsAt);
  const pool = state.db().sql;
  const row = await store.insert(pool, {
    slug,
    title: named,
    created_by: person,
    guests_allowed: body.guests_allowed ?? true,
    starts_at: dbTime(startsAt),
    ends_at: dbTime(endsAt),
  });
  await audit.record(pool, actor, "meet.room_create", `meet_room:${row.id}`, { slug: row.slug });
  const domain = (await service.saved(state)).domain;
  const chatPosted = await postLink(state, person, row, domain, body, c.req.raw.signal);
  const room = view(row, domain, null, nowTimestamp());
  const created: RoomCreated = { ...room, chat_posted: chatPosted };
  return json(created, 201);
}

/** `meet.rooms_get`. */
async function getRoom(state: AppState, c: C): Promise<Response> {
  const id = pathUuid(c, "id");
  const actor = actorOf(c);
  actor.require(READ);
  const row = await store.get(state.db().sql, id);
  if (row === null) throw notFound();
  const domain = (await service.saved(state)).domain;
  const rooms = await liveRooms(state, domain);
  return json(view(row, domain, rooms, nowTimestamp()));
}

/** `meet.rooms_update`: only whoever made the room, or an admin. */
async function updateRoom(state: AppState, c: C): Promise<Response> {
  const id = pathUuid(c, "id");
  const body = await jsonBody(c, RoomUpdate);
  const actor = actorOf(c);
  actor.require(WRITE);
  const pool = state.db().sql;
  const found = await store.get(pool, id);
  if (found === null) throw notFound();
  mayChange(actor, found);
  const newTitle = body.title === undefined || body.title === null ? undefined : title(body.title);
  // `undefined`: leave it; `null`: clear it.
  const startsAt = body.starts_at;
  const endsAt = body.ends_at;
  checkTimes(startsAt === undefined ? found.starts_at : startsAt, endsAt === undefined ? found.ends_at : endsAt);
  const patch: store.Patch = {
    title: newTitle,
    guests_allowed: body.guests_allowed ?? undefined,
    starts_at: startsAt === undefined ? undefined : dbTime(startsAt),
    ends_at: endsAt === undefined ? undefined : dbTime(endsAt),
  };
  const row = await store.update(pool, id, patch);
  if (row === null) throw notFound();
  await audit.record(pool, actor, "meet.room_update", `meet_room:${id}`, { guests_allowed: row.guests_allowed });
  const domain = (await service.saved(state)).domain;
  return json(view(row, domain, null, nowTimestamp()));
}

/** `meet.rooms_delete`: links to it stop working; a call in progress goes on until people leave. */
async function deleteRoom(state: AppState, c: C): Promise<Response> {
  const id = pathUuid(c, "id");
  const actor = actorOf(c);
  actor.require(WRITE);
  const pool = state.db().sql;
  const row = await store.get(pool, id);
  if (row === null) throw notFound();
  mayChange(actor, row);
  if (!(await store.remove(pool, id))) {
    throw notFound();
  }
  await audit.record(pool, actor, "meet.room_delete", `meet_room:${id}`, { slug: row.slug });
  return new Response(null, { status: 204 });
}

/** `meet.join`: a personal link into the call, valid for an hour, that names you. Takes a room id or name. */
async function join(state: AppState, c: C): Promise<Response> {
  const id = pathParam(c, "id");
  const actor = actorOf(c);
  actor.require(WRITE);
  let room: string;
  const asId = parseUuid(id);
  if (typeof asId === "string") {
    const row = await store.get(state.db().sql, asId);
    if (row === null) throw notFound();
    room = row.slug;
  } else {
    checkedRoom(id);
    room = id;
  }
  const domain = await domainOn(state);
  return json(await mint(state, actor, domain, room));
}

/** `meet.invite`: notifies people with an account here and returns the link to send everyone else. */
async function invite(state: AppState, c: C): Promise<Response> {
  const id = pathUuid(c, "id");
  const body = await jsonBody(c, InviteRequest);
  const actor = actorOf(c);
  actor.require(WRITE);
  const row = await store.get(state.db().sql, id);
  if (row === null) throw notFound();
  const domain = await domainOn(state);
  const host = await caller(state, actor);
  const people = [...body.people];
  const shareWith: string[] = [];
  for (const email of body.emails) {
    const person = await personByEmail(state, email.replace(RUST_TRIM, ""));
    if (person !== null && person !== undefined) {
      people.push(person);
    } else {
      shareWith.push(email);
    }
  }
  const unique = [...new Set(people)].toSorted();
  const notified: string[] = [];
  for (const person of unique) {
    const note = Notification.new(
      Kind.Module,
      `${host.name} invited you to a meeting`,
      row.title,
      `${JOIN_PAGE}${row.slug}`,
    );
    note.actor = host.id;
    if ((await send(state, person, note)) !== undefined) {
      notified.push(person);
    }
  }
  const answer: Invited = { link: linkOf(domain, row.slug), notified, share_with: shareWith };
  return json(answer);
}

/**
 * `serde_json::Value::as_u64`: a non-negative integer. A float such as `3.0` (an `F64` from `parseJson`) is not
 * one; an integer beyond 2^53 (raw JSON from `parseJson`) is kept exact. A plain number that is not a safe
 * integer (`1e21`) was written with an exponent, so serde_json held it as an `f64` too.
 */
export function asU64(value: unknown): unknown {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (JSON.isRawJSON(value)) {
    const text = (value as { rawJSON: string }).rawJSON;
    return /^\d+$/.test(text) && BigInt(text) <= 18_446_744_073_709_551_615n ? value : null;
  }
  return null;
}

async function currentStatus(state: AppState, actor: Actor): Promise<MeetStatus> {
  const kept: Saved = await service.saved(state);
  const health = await service.health(state);
  const found = await service.endpoints(state);
  const http = state.http();
  const webAddr = endpoint(found, WEB);
  const web = webAddr === null ? false : await live.answers(http, webAddr, "/");
  const bridgeAddr = endpoint(found, COLIBRI);
  const bridge = bridgeAddr === null ? false : await live.answers(http, bridgeAddr, "/about/health");
  const jicofoAddr = endpoint(found, JICOFO);
  const jicofoStats = jicofoAddr === null ? undefined : await live.fetch(http, jicofoAddr, "/stats");
  const count = (key: string): unknown => {
    if (typeof jicofoStats !== "object" || jicofoStats === null || Array.isArray(jicofoStats)) {
      return null;
    }
    return asU64((jicofoStats as Record<string, unknown>)[key]);
  };
  const advice = actor.can(ADMIN)
    ? firewall.advice(await firewall.probe(health), firewall.Turn.from(kept.turn))
    : [];
  return {
    enabled: kept.domain !== null,
    domain: kept.domain,
    url: kept.domain === null ? null : `https://meet.${kept.domain}`,
    service: ServiceState.from(health),
    web,
    bridge,
    conferences: count("conferences"),
    participants: count("participants"),
    media_port: MEDIA_PORT,
    turn: kept.turn,
    advertise_ips: kept.advertise_ips,
    advice,
  };
}

/** `meet.status`: whether meetings are on, the health of the web app and the bridge, calls and firewall advice. */
async function status(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  actor.require(READ);
  return json(await currentStatus(state, actor));
}

/** axum 0.8's `Option<Json<EnableRequest>>`: no `Content-Type` is `None`; otherwise it must be JSON. */
async function optionalEnableBody(c: C): Promise<EnableRequest> {
  if (c.req.header("content-type") === undefined) {
    return {};
  }
  // A JSON body is read as `Json`; any other content type is the same 415 rejection `Json` gives.
  return jsonBody(c, EnableRequest);
}

/** `meet.enable`: starts the meeting service at `meet.<domain>` and points chat's video call button at it. */
async function enable(state: AppState, c: C): Promise<Response> {
  const body = await optionalEnableBody(c);
  const actor = actorOf(c);
  actor.require(ADMIN);
  const kept = await service.saved(state);
  if (body.turn !== undefined && body.turn !== null) {
    kept.turn = body.turn;
  }
  if (body.advertise_ips !== undefined && body.advertise_ips !== null) {
    kept.advertise_ips = body.advertise_ips;
  }
  await service.save(state, kept);
  const setup = running();
  if (setup === null || setup === undefined) {
    throw MeetError.noSetup();
  }
  const domain = setup.currentDomain();
  if (domain === null || domain === undefined) {
    throw MeetError.noDomain();
  }
  await service.turnOn(state, domain, setup.address(), c.req.raw.signal);
  await audit.record(state.db().sql, actor, "meet.enable", "meet", { domain });
  return json(await currentStatus(state, actor));
}

/** `meet.disable`: stops the meeting service and removes `meet.<domain>`. Room records stay. */
async function disable(state: AppState, c: C): Promise<Response> {
  const actor = actorOf(c);
  actor.require(ADMIN);
  await service.turnOff(state, c.req.raw.signal);
  await audit.record(state.db().sql, actor, "meet.disable", "meet", {});
  return json(await currentStatus(state, actor));
}

function checkedRoom(room: string): void {
  if (!validRoom(room)) {
    throw invalid("invalid_room", "not a meeting room name");
  }
}

/** Jitsi's log-in button (`TOKEN_AUTH_URL`): signed in, on to the call as yourself; else to sign-in first. */
async function auth(state: AppState, c: C): Promise<Response> {
  const query = queryParams(c, AuthQuery);
  const actor = actorOf(c);
  checkedRoom(query.room);
  if (!actor.can(WRITE)) {
    return redirect(`${JOIN_PAGE}${query.room}`);
  }
  const domain = await domainOn(state);
  const joined = await mint(state, actor, domain, query.room);
  return redirect(joined.url);
}

/**
 * The shared link `/meet/<room>`: signed in, on to the call as yourself; else in as a guest,
 * or to sign-in when the room keeps guests out.
 */
async function link(state: AppState, c: C): Promise<Response> {
  const room = pathParam(c, "room");
  const actor = actorOf(c);
  checkedRoom(room);
  const domain = (await service.saved(state)).domain;
  if (domain === null) {
    return redirect("/meetings");
  }
  if (actor.can(WRITE)) {
    const joined = await mint(state, actor, domain, room);
    return redirect(joined.url);
  }
  const named = await store.named(state.db().sql, room);
  let guests: boolean;
  switch (named.kind) {
    case "Room":
      guests = named.room.guests_allowed;
      break;
    case "Unknown":
      guests = true;
      break;
    case "Deleted":
      throw notFound();
  }
  const target = guests ? roomUrl(domain, room) : `${JOIN_PAGE}${room}`;
  return redirect(target);
}
