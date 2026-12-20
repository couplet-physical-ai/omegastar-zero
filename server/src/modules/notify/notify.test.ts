// Exercises module routes, `send` and Apple push against a dedicated database.
// A local HTTP/2 server stands in for Apple's gateway.
// It exports fixture helpers for bouncer-integration.test.ts, which tests the bouncer API.

import { expect, spyOn, test } from "bun:test";
import { createServer, type Http2Session, type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";

import { Actor, type AppState, type Membership, setState, type Sql, settings } from "../../core/index.ts";
import { TempDb, moduleApp, testState } from "../../core/testing.ts";
import { spec as chatSpec } from "../chat/index.ts";
import { p8, verify } from "./apns-test-helpers.ts";
import {
  APNS_URL_SETTING,
  Category,
  type InboxItem,
  Kind,
  Notification,
  nameOf,
  personByEmail,
  send,
  spec,
  STOP_GRACE_MS,
  stop,
} from "./index.ts";
import { defaultPreferences, kindAsStr, kindCategory, preferencesAllows } from "./model.ts";

/** JSON answers, read like serde_json `Value`s. */
export type Value = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Database tests create a database and run two modules' migrations; give them room. */
const TIMEOUT_MS = 60_000;

/**
 * Registers tests only when this file runs directly.
 * bouncer-integration.test.ts imports the fixture helpers without rerunning these tests.
 */
function it(name: string, body: () => Promise<void> | void): void {
  if (import.meta.main) {
    test(name, body, TIMEOUT_MS);
  }
}

/** The header the test authenticator reads the actor from (Rust put the actor in the request extensions). */
const ACTOR_HEADER = "x-test-actor";

function actorFrom(headers: Headers): Actor {
  const text = headers.get(ACTOR_HEADER);
  return text === null ? Actor.anonymous() : new Actor(JSON.parse(text));
}

/** The operation ids of a document: get, post, put and delete of every path. */
function operationIds(doc: Value): string[] {
  return Object.values(doc.paths as Record<string, Value>).flatMap((path) =>
    [path.get, path.post, path.put, path.delete]
      .filter((operation) => operation !== undefined)
      .flatMap((operation) => (typeof operation.operationId === "string" ? [operation.operationId] : [])),
  );
}

it("every_operation_is_described_for_agents", () => {
  const ids = operationIds(spec().openapi());
  ids.sort();
  expect(ids).toEqual([
    "notify.apns_clear",
    "notify.apns_get",
    "notify.apns_set",
    "notify.device_list",
    "notify.device_register",
    "notify.device_remove",
    "notify.events",
    "notify.inbox",
    "notify.inbox_read",
    "notify.preferences_get",
    "notify.preferences_set",
    "notify.send",
    "notify.test",
  ]);
});

/** A fresh database with this module's and chat's tables. */
export class Fixture {
  private readonly streams: EventStream[] = [];

  private constructor(
    readonly state: AppState,
    private readonly temp: TempDb,
  ) {}

  /** `null` without `OMZ_TEST_DATABASE_URL`. */
  static async create(): Promise<Fixture | null> {
    const temp = await TempDb.create();
    if (temp === null) {
      return null;
    }
    const state = testState([spec(), chatSpec()], { authenticator: (_state, headers) => Promise.resolve(actorFrom(headers)) });
    await state.attachDb(await temp.connect());
    await state.db().sql.unsafe("CREATE TABLE omz.people (id uuid PRIMARY KEY, email text NOT NULL, name text NOT NULL)");
    await setState(state, "chat", "disabled");
    return new Fixture(state, temp);
  }

  pool(): Sql {
    return this.state.db().sql;
  }

  /** The module's routes, as `(spec().routes)(state).oneshot(request)` with `actor` in the request. */
  request(actor: Actor, method: string, uri: string, body?: Value): Promise<Response> {
    const headers: Record<string, string> = { [ACTOR_HEADER]: JSON.stringify(actor.data) };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const app = moduleApp(this.state, [spec()]);
    return Promise.resolve(
      app.request(uri, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    );
  }

  async call(actor: Actor, method: string, uri: string, body?: Value): Promise<[number, Value]> {
    const response = await this.request(actor, method, uri, body);
    const text = await response.text();
    let value: Value = null;
    try {
      value = JSON.parse(text);
    } catch {
      // `unwrap_or(Value::Null)`.
    }
    return [response.status, value];
  }

  get(actor: Actor, uri: string): Promise<[number, Value]> {
    return this.call(actor, "GET", uri);
  }

  post(actor: Actor, uri: string, body: Value): Promise<[number, Value]> {
    return this.call(actor, "POST", uri, body);
  }

  put(actor: Actor, uri: string, body: Value): Promise<[number, Value]> {
    return this.call(actor, "PUT", uri, body);
  }

  /** Keeps an open event stream so `drop` can close it, as dropping the Rust stream did. */
  track(reader: EventStream): void {
    this.streams.push(reader);
  }

  /** Stops the module as the server's drain does, so no push is left using the database, then drops it. */
  async drop(): Promise<void> {
    for (const reader of this.streams) {
      await reader.cancel().catch(() => {});
    }
    await stop(this.state);
    await this.state.db().close();
    await this.temp.drop();
  }
}

export function member(id: string): Actor {
  return Actor.user({ id, email: `${id.replaceAll("-", "")}@example.com`, roles: ["notify:read", "notify:write"] });
}

function admin(id: string): Actor {
  return Actor.user({ id, email: "ada@example.com", roles: ["admin"] });
}

function moduleKey(): Actor {
  return Actor.apiKey({ key_id: v7(), owner: v7(), scopes: ["notify:send"] });
}

const v7 = (): string => Bun.randomUUIDv7();

const DEVICES = "/api/v1/notify/devices";
const INBOX = "/api/v1/notify/inbox";
const READ = "/api/v1/notify/inbox/read";
const PREFERENCES = "/api/v1/notify/preferences";
const APNS = "/api/v1/notify/apns";
const TEST = "/api/v1/notify/test";

function device(token: string): Value {
  return { platform: "ios", token, bundle_id: "org.example.app", environment: "sandbox", name: "Phone" };
}

function field(list: Value, key: string): string[] {
  return (list as Value[]).map((item) => {
    expect(typeof item[key]).toBe("string");
    return item[key] as string;
  });
}

it("devices_belong_to_one_person_and_tokens_move_with_them", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const [ada, mara] = [member(v7()), member(v7())];
  const [status, first] = await fx.post(ada, DEVICES, device(" 00AAff "));
  expect(status).toBe(200);
  expect([first.token, first.environment, first.platform]).toEqual(["00aaff", "sandbox", "ios"]);
  const renamed = device("00aaff");
  renamed.name = "  ";
  renamed.environment = "production";
  const [, moved] = await fx.post(mara, DEVICES, renamed);
  expect(moved.id).toBe(first.id);
  expect(moved.name).toBe("Phone");
  expect(moved.environment).toBe("production");
  const [, adaList] = await fx.get(ada, DEVICES);
  expect(adaList).toEqual({ items: [], next_cursor: null });
  const [, maraList] = await fx.get(mara, DEVICES);
  expect(maraList.items[0].id).toBe(first.id);
  const path = `${DEVICES}/${first.id as string}`;
  expect((await fx.call(ada, "DELETE", path))[0]).toBe(404);
  expect((await fx.call(mara, "DELETE", path))[0]).toBe(204);
  const [, empty] = await fx.get(mara, DEVICES);
  expect(empty.items).toEqual([]);
  await fx.drop();
});

it("devices_need_a_hex_token_a_bundle_and_write_permission", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const ada = v7();
  const tooLong = "a".repeat(201);
  for (const [token, bundle] of [
    ["", "b"],
    ["xyz", "b"],
    [tooLong, "b"],
    ["ab", " "],
  ] as const) {
    const body = device(token);
    body.bundle_id = bundle;
    const [status, error] = await fx.post(member(ada), DEVICES, body);
    expect(status, `${token} ${JSON.stringify(error)}`).toBe(400);
  }
  expect((await fx.post(member(ada), DEVICES, device("a".repeat(200))))[0]).toBe(200);
  const reader = Actor.user({ id: ada, email: "r@example.com", roles: ["notify:read"] });
  expect((await fx.post(reader, DEVICES, device("ab")))[0]).toBe(403);
  expect((await fx.get(reader, DEVICES))[0]).toBe(200);
  expect((await fx.get(Actor.setup(), DEVICES))[0]).toBe(403);
  await fx.drop();
});

function note(kind: Kind, title: string): Notification {
  return Notification.new(kind, title, "body", "/somewhere");
}

export async function addPerson(fx: Fixture, id: string, name: string): Promise<void> {
  await fx
    .pool()
    .unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [
      id,
      `${name.toLowerCase().replaceAll(" ", ".")}@example.com`,
      name,
    ]);
}

/** `send(..).await.unwrap()`. */
async function sent(state: AppState, person: string, notification: Notification): Promise<InboxItem> {
  const item = await send(state, person, notification);
  if (item === undefined) {
    throw new Error("send wrote no inbox row");
  }
  return item;
}

it("inbox_rows_name_the_actor_from_people", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const [ada, mara] = [v7(), v7()];
  await addPerson(fx, mara, "Mara Okafor");
  const plain = await sent(fx.state, ada, note(Kind.DocsComment, "one"));
  expect(plain.data).toEqual({});
  expect(plain.actor).toBeUndefined();
  const withActor: Notification = { ...note(Kind.ConnectionRequest, "two"), actor: mara, data: { request_id: "r1" } };
  const named = await sent(fx.state, ada, withActor);
  const actor = named.actor;
  expect([actor?.id, actor?.name]).toEqual([mara, "Mara Okafor"]);
  expect(actor?.email).toBe("mara.okafor@example.com");
  expect(named.data).toEqual({ request_id: "r1" });
  expect(named.kind).toBe("connections.request");
  const ghost: Notification = { ...note(Kind.AccessRole, "three"), actor: v7() };
  expect((await sent(fx.state, ada, ghost)).actor).toBeUndefined();
  await setState(fx.state, "notify", "disabled");
  expect(await send(fx.state, ada, note(Kind.DocsComment, "off"))).toBeUndefined();
  await fx.drop();
});

it("the_inbox_pages_newest_first", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const [ada, mara] = [v7(), v7()];
  for (const title of ["one", "two", "three"]) {
    await sent(fx.state, ada, note(Kind.DocsComment, title));
  }
  await sent(fx.state, mara, note(Kind.DocsComment, "not ada's"));
  const [, page] = await fx.get(member(ada), `${INBOX}?limit=2`);
  expect(page.unread_count).toBe(3);
  expect(field(page.items, "title")).toEqual(["three", "two"]);
  expect(page.items[0].actor).toBeUndefined();
  expect(typeof page.next_cursor).toBe("string");
  const cursor = page.next_cursor as string;
  const [, rest] = await fx.get(member(ada), `${INBOX}?limit=2&cursor=${cursor}`);
  expect(field(rest.items, "title")).toEqual(["one"]);
  expect(rest.next_cursor).toBeNull();
  const [, theirs] = await fx.get(member(mara), INBOX);
  expect(field(theirs.items, "title")).toEqual(["not ada's"]);
  expect(theirs.unread_count).toBe(1);
  await fx.drop();
});

/** A cursor made of `json`, as the server encodes one. */
function cursorOf(json: string): string {
  return Buffer.from(json).toString("base64url");
}

// Beyond the Rust tests: the cursor is `cursor_key::<Uuid>()`, so a bad one is refused as `invalid_cursor`
// (the message follows the JSON library and is not pinned here).
it("a_bad_inbox_cursor_answers_serde_json_text", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const ada = v7();
  for (const json of ['"x"', "5"]) {
    const [status, error] = await fx.get(member(ada), `${INBOX}?cursor=${cursorOf(json)}`);
    const fields = error.error.fields === undefined ? undefined : Object.keys(error.error.fields).toSorted();
    expect([json, status, error.error.code, fields]).toEqual([json, 400, "invalid_cursor", undefined]);
  }
  const upper = cursorOf(`"${ada.toUpperCase()}"`);
  expect((await fx.get(member(ada), `${INBOX}?cursor=${upper}`))[0]).toBe(200);
  await fx.drop();
});

it("marking_read_lowers_the_unread_count", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const ada = v7();
  const ids: string[] = [];
  for (const title of ["one", "two", "three"]) {
    ids.push((await sent(fx.state, ada, note(Kind.DocsComment, title))).id);
  }
  const [status, marked] = await fx.post(member(ada), READ, { ids: [ids[1], v7()] });
  expect([status, marked]).toEqual([200, { unread_count: 2 }]);
  const [, unread] = await fx.get(member(ada), `${INBOX}?unread=true`);
  expect(field(unread.items, "title")).toEqual(["three", "one"]);
  const [, all] = await fx.get(member(ada), `${INBOX}?unread=false`);
  expect(field(all.items, "title")).toEqual(["three", "two", "one"]);
  expect(typeof all.items[1].read_at).toBe("string");
  expect(all.items[0].read_at).toBeNull();
  expect((await fx.post(member(ada), READ, {}))[0]).toBe(400);
  const [, cleared] = await fx.post(member(ada), READ, { all: true, ids: [] });
  expect(cleared).toEqual({ unread_count: 0 });
  await fx.drop();
});

/** The body of an open `/api/v1/notify/events` answer, read chunk by chunk. */
export interface EventStream {
  read(): Promise<{ done: true; value?: undefined } | { done: false; value: Uint8Array }>;
  cancel(): Promise<void>;
}

/** The next chunk of an event stream, within five seconds. */
export async function nextEvent(stream: EventStream): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("no event within 5 s")), 5_000);
  });
  try {
    const chunk = await Promise.race([stream.read(), late]);
    if (chunk.done) {
      throw new Error("the event stream ended");
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(chunk.value);
  } finally {
    clearTimeout(timer);
  }
}

export function unreadEvent(count: number): string {
  return `event: unread\ndata: {"unread_count":${count}}\n\n`;
}

export async function openEvents(fx: Fixture, actor: Actor): Promise<EventStream> {
  const response = await fx.request(actor, "GET", "/api/v1/notify/events");
  expect(response.status).toBe(200);
  if (response.body === null) {
    throw new Error("the event stream has no body");
  }
  const reader = response.body.getReader();
  fx.track(reader);
  return reader;
}

it("the_event_stream_starts_with_the_count_then_carries_each_change", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const ada = v7();
  await sent(fx.state, ada, note(Kind.DocsMention, "before"));
  const stream = await openEvents(fx, member(ada));
  expect(await nextEvent(stream)).toBe(unreadEvent(1));
  const item = await sent(fx.state, ada, note(Kind.DocsMention, "live"));
  const event = await nextEvent(stream);
  const prefix = "event: notification\ndata: ";
  expect(event.startsWith(prefix)).toBe(true);
  const data = JSON.parse(event.slice(prefix.length).trim());
  expect([data.id, data.title]).toEqual([item.id, "live"]);
  expect(await nextEvent(stream)).toBe(unreadEvent(2));
  await fx.post(member(ada), READ, { all: true });
  expect(await nextEvent(stream)).toBe(unreadEvent(0));
  await fx.drop();
});

function everything(): Value {
  return {
    chat_direct: true,
    chat_mention: true,
    chat_followed: true,
    connections: true,
    docs: true,
    passwords: true,
    access: true,
    modules: true,
    server: true,
  };
}

it("preferences_default_to_everything_and_quiet_hours_are_checked", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const ada = member(v7());
  expect((await fx.get(ada, PREFERENCES))[1]).toEqual(everything());
  const chosen = {
    chat_direct: true,
    chat_mention: false,
    chat_followed: true,
    connections: true,
    docs: false,
    passwords: true,
    access: true,
    modules: false,
    server: false,
    quiet_hours: { start: "22:00", end: "07:00", tz: "Europe/Berlin" },
  };
  const [status, saved] = await fx.put(ada, PREFERENCES, chosen);
  expect([status, saved]).toEqual([200, chosen]);
  expect((await fx.get(ada, PREFERENCES))[1]).toEqual(chosen);
  expect((await fx.get(member(v7()), PREFERENCES))[1]).toEqual(everything());
  const bad = { quiet_hours: { start: "22:00", end: "07:00", tz: "Nowhere/City" } };
  const [badStatus, error] = await fx.put(ada, PREFERENCES, bad);
  expect(badStatus).toBe(400);
  expect(error.error.code).toBe("invalid_quiet_hours");
  expect(error.error.fields).toEqual({ "quiet_hours.tz": "Use a time zone such as Europe/Berlin" });
  expect((await fx.get(ada, PREFERENCES))[1]).toEqual(chosen);
  await fx.drop();
});

function apnsSetup(team: string, key: string, pem: string | null): Value {
  const setup: Value = { team_id: team, key_id: key, bundle_id: "org.example.app", environment: "sandbox" };
  if (pem !== null) {
    setup.key_p8 = pem;
  }
  return setup;
}

it("apple_push_setup_is_for_admins_and_keeps_the_key_inside", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const ada = admin(v7());
  const [pem] = p8();
  expect((await fx.get(member(v7()), APNS))[0]).toBe(403);
  const empty = { team_id: "", key_id: "", bundle_id: "", environment: "production", configured: false };
  expect((await fx.get(ada, APNS))[1]).toEqual(empty);
  const [status, view] = await fx.put(ada, APNS, apnsSetup(" TEAM123456 ", "KEY1234567", pem));
  expect(status, JSON.stringify(view)).toBe(200);
  const configured = {
    team_id: "TEAM123456",
    key_id: "KEY1234567",
    bundle_id: "org.example.app",
    environment: "sandbox",
    configured: true,
  };
  expect(view).toEqual(configured);
  const stored = await settings.get(fx.pool(), "notify.apns");
  expect(stored).toBeDefined();
  expect(JSON.stringify(stored).includes("PRIVATE KEY")).toBe(false);
  const [, kept] = await fx.put(ada, APNS, apnsSetup("TEAM123456", "KEY1234567", null));
  expect(kept).toEqual(configured);
  const [badStatus, error] = await fx.put(ada, APNS, apnsSetup("T", "K", "nope"));
  expect(badStatus).toBe(400);
  expect(error.error.code).toBe("invalid_apns_key");
  expect(Object.keys(error.error.fields)).toEqual(["key_p8"]);
  expect(typeof error.error.fields.key_p8).toBe("string");
  for (const [team, key, name] of [
    [" ", "K", "team_id"],
    ["T", "", "key_id"],
  ] as const) {
    const [fieldStatus, fieldError] = await fx.put(ada, APNS, apnsSetup(team, key, null));
    expect(fieldStatus).toBe(400);
    expect([name, Object.keys(fieldError.error.fields)]).toEqual([name, [name]]);
    expect(typeof fieldError.error.fields[name], name).toBe("string");
  }
  expect((await fx.get(ada, APNS))[1]).toEqual(configured);
  const [audited] = await fx
    .pool()
    .unsafe("SELECT count(*) AS count FROM omz.audit_log WHERE action LIKE 'notify.apns%'");
  expect(Number(audited?.["count"])).toBe(2);
  expect((await fx.call(ada, "DELETE", APNS))[0]).toBe(204);
  expect((await fx.get(ada, APNS))[1].configured).toBe(false);
  await fx.drop();
});

interface Pushed {
  token: string;
  headers: IncomingHttpHeaders;
  body: Value;
}

interface Apple {
  url: string;
  seen: Pushed[];
  /** Tokens whose push the client cancelled before Apple answered. */
  cancelled: string[];
  close(): void;
}

/**
 * A local HTTP/2 stand-in for Apple's gateway; returns its URL and what it received.
 * Tokens starting `beef` never get an answer; `dea1` gets a 410 after 50 ms.
 */
async function mockApple(): Promise<Apple> {
  const seen: Pushed[] = [];
  const cancelled: string[] = [];
  const sessions = new Set<Http2Session>();
  // `node:http2`'s plain server speaks only HTTP/2 (prior knowledge), as Apple does.
  const server = createServer();
  server.on("session", (session: Http2Session) => {
    sessions.add(session);
    session.on("close", () => sessions.delete(session));
  });
  server.on("stream", (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    const path = String(headers[":path"]);
    const match = /^\/3\/device\/([^/]+)$/.exec(path);
    if (headers[":method"] !== "POST" || match === null) {
      stream.respond({ ":status": 404 });
      stream.end();
      return;
    }
    const token = decodeURIComponent(match[1] ?? "");
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => {
      seen.push({ token, headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      if (token.startsWith("beef")) {
        stream.on("close", () => cancelled.push(token));
        return;
      }
      if (token.startsWith("dea1")) {
        setTimeout(() => {
          stream.respond({ ":status": 410 });
          stream.end('{"reason":"Unregistered"}');
        }, 50);
        return;
      }
      let answer: [number, string];
      switch (token.slice(0, 4)) {
        case "dead":
          answer = [410, '{"reason":"Unregistered"}'];
          break;
        case "bad0":
          answer = [400, '{"reason":"BadDeviceToken"}'];
          break;
        case "cafe":
          answer = [429, '{"reason":"TooManyRequests"}'];
          break;
        default:
          answer = [200, ""];
      }
      stream.respond({ ":status": answer[0] });
      stream.end(answer[1]);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    cancelled,
    close: () => {
      for (const session of sessions) {
        session.destroy();
      }
      server.close();
    },
  };
}

async function configureApple(fx: Fixture, url: string): Promise<Uint8Array> {
  const [pem, publicKey] = p8();
  const [status] = await fx.put(admin(v7()), APNS, apnsSetup("TEAMPUSH01", "KEYPUSH001", pem));
  expect(status).toBe(200);
  await settings.set(fx.pool(), APNS_URL_SETTING, url);
  return publicKey;
}

it("test_pushes_report_missing_devices_and_missing_setup", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const ada = member(v7());
  const [status, nothing] = await fx.post(ada, TEST, {});
  expect(status).toBe(200);
  expect(nothing.devices).toEqual([]);
  const [, page] = await fx.get(ada, INBOX);
  expect(page.items[0].id).toBe(nothing.inbox_id);
  expect(page.items[0].kind).toBe("notify.test");
  await fx.post(ada, DEVICES, device("00aa"));
  const [, unconfigured] = await fx.post(ada, TEST, {});
  expect(field(unconfigured.devices, "result")).toEqual(["not_configured"]);
  expect(unconfigured.devices[0].name).toBe("Phone");
  await fx.drop();
});

it("a_test_push_reaches_apple_signed_and_dead_devices_are_dropped", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const ada = member(v7());
  const apple = await mockApple();
  try {
    for (const token of ["00aa", "dead01", "bad001", "cafe01"]) {
      await fx.post(ada, DEVICES, device(token));
    }
    const publicKey = await configureApple(fx, `${apple.url}/`);
    const [status, report] = await fx.post(ada, TEST, {});
    expect(status, JSON.stringify(report)).toBe(200);
    expect(field(report.devices, "result")).toEqual(["sent", "removed", "removed", "failed"]);
    expect((report.devices as Value[]).map((d) => d.status)).toEqual([200, 410, 400, 429]);
    expect((report.devices as Value[]).map((d) => d.reason)).toEqual([
      null,
      "Unregistered",
      "BadDeviceToken",
      "TooManyRequests",
    ]);
    const pushed = [...apple.seen];
    expect(pushed.length).toBe(4);
    const first = pushed[0] as Pushed;
    expect(first.token).toBe("00aa");
    expect(first.headers["apns-topic"]).toBe("org.example.app");
    expect(first.headers["apns-push-type"]).toBe("alert");
    expect(first.headers["apns-priority"]).toBe("10");
    const bearer = String(first.headers.authorization);
    expect(bearer.startsWith("Bearer ")).toBe(true);
    const [header, claims] = verify(bearer.slice("Bearer ".length), publicKey) as [Value, Value];
    expect([header.kid, claims.iss]).toEqual(["KEYPUSH001", "TEAMPUSH01"]);
    expect(first.body.omz.id).toBe(report.inbox_id);
    expect(first.body.omz.kind).toBe("notify.test");
    expect(first.body.aps.badge).toBe(1);
    expect(first.body.aps.category).toBe("GENERIC");
    const [, left] = await fx.get(ada, DEVICES);
    expect(field(left.items, "token")).toEqual(["00aa", "cafe01"]);
  } finally {
    apple.close();
  }
  await fx.drop();
});

/** `format!("{:02}", n)`. */
function pad(n: number): string {
  return String(n).padStart(2, "0");
}

async function pushesAfter(seen: Pushed[], count: number): Promise<Pushed[]> {
  for (let i = 0; i < 100; i += 1) {
    if (seen.length >= count) {
      break;
    }
    await Bun.sleep(50);
  }
  await Bun.sleep(200);
  return [...seen];
}

it("preferences_and_quiet_hours_keep_pushes_in_the_inbox", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const person = v7();
  const ada = member(person);
  const apple = await mockApple();
  try {
    await configureApple(fx, apple.url);
    await fx.post(ada, DEVICES, device("00bb"));
    await fx.put(ada, PREFERENCES, { docs: false });
    await sent(fx.state, person, note(Kind.DocsComment, "held"));
    await sent(fx.state, person, note(Kind.AccessRole, "pushed"));
    const pushed = await pushesAfter(apple.seen, 1);
    expect(pushed.map((p) => p.body.aps.alert.title)).toEqual(["pushed"]);
    expect(pushed[0]?.body.aps.badge).toBe(2);
    const hour = new Date().getUTCHours();
    const window = {
      quiet_hours: { start: `${pad((hour + 23) % 24)}:00`, end: `${pad((hour + 2) % 24)}:00`, tz: "UTC" },
    };
    await fx.put(ada, PREFERENCES, window);
    const [, report] = await fx.post(ada, TEST, {});
    expect(field(report.devices, "result")).toEqual(["sent"]);
    const before = apple.seen.length;
    await sent(fx.state, person, note(Kind.AccessRole, "quiet"));
    expect((await pushesAfter(apple.seen, before + 1)).length).toBe(before);
    expect((await fx.get(ada, INBOX))[1].unread_count).toBe(4);
  } finally {
    apple.close();
  }
  await fx.drop();
});

/** A membership lookup that knows every person as mara@example.com. */
function directory(_state: AppState, _person: string): Promise<Membership> {
  return Promise.resolve({ email: "mara@example.com", groups: [] });
}

it("people_are_found_by_email_and_named_by_people", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const mara = v7();
  await addPerson(fx, mara, "Mara Okafor");
  expect(await personByEmail(fx.state, " MARA.okafor@example.com ")).toBe(mara);
  expect(await personByEmail(fx.state, "nobody@example.com")).toBeUndefined();
  expect(await nameOf(fx.state, mara)).toBe("Mara Okafor");
  expect(await nameOf(fx.state, v7())).toBe("Someone");
  await fx.pool().unsafe("DROP TABLE omz.people");
  expect(await personByEmail(fx.state, "mara.okafor@example.com")).toBeUndefined();
  expect(await nameOf(fx.state, mara)).toBe("Someone");
  fx.state.setMembership(directory);
  expect(await nameOf(fx.state, mara)).toBe("mara@example.com");
  await fx.drop();
});

it("holders_of_notify_send_reach_other_people_s_inboxes", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const [ada, mara] = [v7(), v7()];
  const module = moduleKey();
  await addPerson(fx, mara, "Mara Okafor");
  const body = {
    to: [ada, mara, ada],
    title: "Mara greeted you",
    subtitle: "Hello module",
    body: "Hello",
    url: "/p/hello",
    actor: mara,
    data: { greeting: 7 },
  };
  const [status, error] = await fx.post(member(ada), "/api/v1/notify/send", body);
  expect([status, error.error.code]).toEqual([403, "forbidden"]);
  const [sentStatus, delivered] = await fx.post(module, "/api/v1/notify/send", body);
  expect(sentStatus).toBe(200);
  const people = field(delivered.items, "person_id");
  const expected = [ada, mara].toSorted();
  expect(people).toEqual(expected);
  const [, inbox] = await fx.get(member(ada), INBOX);
  const item = inbox.items[0];
  expect(item.kind).toBe("module");
  expect(item.title).toBe("Mara greeted you");
  expect(item.url).toBe("/p/hello");
  expect(item.data.greeting).toBe(7);
  expect(item.data.sender).toEqual(module.person());
  expect(item.subtitle).toBe("Hello module");
  expect(item.actor.name).toBe("Mara Okafor");
  expect(inbox.unread_count).toBe(1);
  for (const [bad, name] of [
    [{ to: [], title: "t", url: "/x" }, "to"],
    [{ to: [ada], title: " ", url: "/x" }, "title"],
    [{ to: [ada], title: "t", url: "https://elsewhere" }, "url"],
  ] as const) {
    const [badStatus, badError] = await fx.post(module, "/api/v1/notify/send", bad);
    expect([badStatus, badError.error.code], name).toEqual([400, "invalid_notification"]);
    expect([name, Object.keys(badError.error.fields)]).toEqual([name, [name]]);
    expect(typeof badError.error.fields[name], name).toBe("string");
  }
  const [plainStatus, plain] = await fx.post(module, "/api/v1/notify/send", {
    to: [mara],
    title: "t",
    url: "/x",
    data: "plain",
  });
  expect(plainStatus).toBe(200);
  const [, theirs] = await fx.get(member(mara), INBOX);
  expect(theirs.items[0].id).toBe(plain.items[0].id);
  expect(theirs.items[0].data.value).toBe("plain");
  await fx.drop();
});

it("module_notifications_follow_their_own_switch", () => {
  const preferences = defaultPreferences();
  expect(preferencesAllows(preferences, Kind.Module)).toBe(true);
  preferences.modules = false;
  expect(preferencesAllows(preferences, Kind.Module)).toBe(false);
  expect(kindAsStr(Kind.Module)).toBe("module");
  expect(kindCategory(Kind.Module)).toBe(Category.Generic);
});

it("module_notifications_push_with_their_thread_and_their_own_switch", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const person = v7();
  const ada = member(person);
  const module = moduleKey();
  const apple = await mockApple();
  try {
    await configureApple(fx, apple.url);
    await fx.post(ada, DEVICES, device("00cc"));
    const notification = (title: string): Value => ({ to: [person], title, url: "/p/hello", thread: "hello" });
    await fx.post(module, "/api/v1/notify/send", notification("pushed"));
    const pushed = await pushesAfter(apple.seen, 1);
    expect(pushed.length).toBe(1);
    expect(pushed[0]?.body.aps["thread-id"]).toBe("hello");
    expect(pushed[0]?.body.aps.category).toBe("GENERIC");
    expect(pushed[0]?.body.omz.kind).toBe("module");
    await fx.put(ada, PREFERENCES, { modules: false });
    await fx.post(module, "/api/v1/notify/send", notification("held"));
    expect((await pushesAfter(apple.seen, 2)).length).toBe(1);
    expect((await fx.get(ada, INBOX))[1].unread_count).toBe(2);
  } finally {
    apple.close();
  }
  await fx.drop();
});

it("notify_send_takes_up_to_a_hundred_people", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const module = moduleKey();
  const crowd = Array.from({ length: 101 }, () => v7());
  const [status] = await fx.post(module, "/api/v1/notify/send", { to: crowd, title: "t", url: "/x" });
  expect(status).toBe(400);
  const hundred = crowd.slice(0, 100);
  const [okStatus, delivered] = await fx.post(module, "/api/v1/notify/send", { to: hundred, title: "t", url: "/x" });
  expect(okStatus, JSON.stringify(delivered)).toBe(200);
  expect(delivered.items.length).toBe(100);
  await fx.drop();
});

/** Lines the server logged to stderr while `body` ran. */
async function logged(body: () => Promise<void>): Promise<string> {
  const write = spyOn(process.stderr, "write");
  try {
    await body();
    return write.mock.calls.map(([chunk]) => String(chunk)).join("");
  } finally {
    write.mockRestore();
  }
}

it("the_stop_waits_for_a_push_in_flight", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const person = v7();
  const apple = await mockApple();
  try {
    await fx.post(member(person), DEVICES, device("dea101"));
    await configureApple(fx, apple.url);
    await sent(fx.state, person, note(Kind.Test, "slow"));
    expect((await pushesAfter(apple.seen, 1)).length).toBe(1);
    await stop(fx.state);
    // Apple answered 410 within the grace, so the push finished and dropped the device.
    expect((await fx.get(member(person), DEVICES))[1].items).toEqual([]);
    expect(apple.cancelled).toEqual([]);
  } finally {
    apple.close();
  }
  await fx.drop();
});

it("a_push_hung_on_apple_does_not_hold_the_stop", async () => {
  const fx = await Fixture.create();
  if (fx === null) return;
  const person = v7();
  const apple = await mockApple();
  let took = 0;
  try {
    await fx.post(member(person), DEVICES, device("beef01"));
    await configureApple(fx, apple.url);
    // `send` answers at once; the push runs on and hangs on Apple.
    await sent(fx.state, person, note(Kind.Test, "hung"));
    expect((await pushesAfter(apple.seen, 1)).length).toBe(1);
    const lines = await logged(async () => {
      const started = performance.now();
      await stop(fx.state);
      took = performance.now() - started;
      // The cancelled push resets its stream and never reaches the database again.
      for (let i = 0; i < 100 && apple.cancelled.length === 0; i += 1) {
        await Bun.sleep(10);
      }
      await fx.drop();
    });
    expect(apple.cancelled).toEqual(["beef01"]);
    expect(lines).not.toContain("push failed");
    expect(lines).not.toContain("CONNECTION_ENDED");
  } finally {
    apple.close();
  }
  const report = `stop took ${took.toFixed(0)} ms with a ${STOP_GRACE_MS} ms grace`;
  expect(took, report).toBeGreaterThanOrEqual(STOP_GRACE_MS - 5);
  expect(took, report).toBeLessThan(1_000);
  process.stdout.write(`${report}\n`);
});
