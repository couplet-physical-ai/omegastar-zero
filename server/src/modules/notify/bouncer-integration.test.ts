// Exercises Zulip's push-bouncer calls end to end against a dedicated database.
// It uses the fixture exported by notify.test.ts.

import { expect, test } from "bun:test";
import { createServer } from "node:net";

import { type AppState, parseUuid, SocketAddr } from "../../core/index.ts";
import { router, serveAt, zulipEnv } from "./bouncer.ts";
import { addPerson, Fixture, member, nextEvent, openEvents, unreadEvent, type Value } from "./notify.test.ts";

/** Database tests create a database and run two modules' migrations; give them room. */
const TIMEOUT_MS = 60_000;

function basic(id: string, key: string): string {
  return `Basic ${Buffer.from(`${id}:${key}`, "utf8").toString("base64")}`;
}

interface Bounced {
  method: string;
  uri: string;
  headers: Record<string, string>;
  body: string;
}

async function bounce(state: AppState, auth: string, request: Bounced): Promise<[number, Value]> {
  const headers = { ...request.headers, authorization: auth };
  // A fetch `Request` cannot carry a body on GET; the Rust test sent an empty one.
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;
  const response = await router(state).request(request.uri, { method: request.method, headers, body });
  const text = await response.text();
  let value: Value = null;
  try {
    value = JSON.parse(text);
  } catch {
    // `unwrap_or(Value::Null)`.
  }
  return [response.status, value];
}

function form(method: string, uri: string, body: string): Bounced {
  return { method, uri, headers: { "content-type": "application/x-www-form-urlencoded" }, body };
}

function notify(body: Value): Bounced {
  return {
    method: "POST",
    uri: "/api/v1/remotes/push/notify",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function envValue(env: [string, string][], key: string): string {
  const found = env.find(([k]) => k === key);
  if (found === undefined) {
    throw new Error(`no ${key} in the Zulip environment`);
  }
  return found[1];
}

/** The credentials setup hands Zulip, as an `Authorization` header. */
async function credentials(fx: Fixture): Promise<string> {
  const env = await zulipEnv(fx.state);
  return basic(envValue(env, "SECRETS_zulip_org_id"), envValue(env, "SECRETS_zulip_org_key"));
}

test(
  "zulip_gets_stable_settings_and_only_its_credentials_pass",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    const env = await zulipEnv(fx.state);
    expect(env).toEqual(await zulipEnv(fx.state));
    const value = (key: string): string => envValue(env, key);
    expect(value("SETTING_ZULIP_SERVICES_URL")).toBe("http://host.containers.internal:7445");
    expect(value("SETTING_ZULIP_SERVICE_PUSH_NOTIFICATIONS")).toBe("True");
    expect(value("no_proxy")).toBe("host.containers.internal:7445");
    expect(value("NO_PROXY")).toBe("host.containers.internal:7445");
    expect(value("SETTING_ZULIP_SERVICE_SUBMIT_USAGE_STATISTICS")).toBe("False");
    const [id, key] = [value("SECRETS_zulip_org_id"), value("SECRETS_zulip_org_key")];
    expect(key.length).toBe(64);
    expect(typeof parseUuid(id)).toBe("string");
    const register = (): Bounced => form("POST", "/api/v1/remotes/push/register", "token=00&token_kind=1");
    for (const wrong of [basic(id, "nope"), basic("other", key), "Bearer x", "Basic !!"]) {
      const [status, error] = await bounce(fx.state, wrong, register());
      expect(status, wrong).toBe(401);
      expect(error.code).toBe("INVALID_ZULIP_SERVER");
    }
    const auth = basic(id, key);
    const [status, ok] = await bounce(fx.state, auth, register());
    expect([status, ok]).toEqual([200, { result: "success", msg: "" }]);
    const [missingStatus, missing] = await bounce(
      fx.state,
      auth,
      form("POST", "/api/v1/remotes/push/e2ee/register", ""),
    );
    expect([missingStatus, missing.result]).toEqual([400, "error"]);
    await fx.drop();
  },
  TIMEOUT_MS,
);

/** `utf8_percent_encode(text, NON_ALPHANUMERIC)`: every byte but ASCII letters and digits as `%XX`. */
function percentEncode(text: string): string {
  let out = "";
  for (const byte of Buffer.from(text, "utf8")) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

test(
  "zulip_uploads_nothing_and_learns_its_realms_can_push",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    const auth = await credentials(fx);
    const statusRequest = form("GET", "/api/v1/remotes/server/analytics/status", "");
    const [, progress] = await bounce(fx.state, auth, statusRequest);
    for (const key of ["last_realm_count_id", "last_installation_count_id", "last_realmauditlog_id"]) {
      expect(progress[key], key).toBe(2_147_483_647);
    }
    const realms = '[{"uuid":"6a1c0f6e-0000-4000-8000-000000000001","host":"x"},{"host":"no uuid"}]';
    const body = `realms=${percentEncode(realms)}&version=11.6`;
    const [, analytics] = await bounce(fx.state, auth, form("POST", "/api/v1/remotes/server/analytics", body));
    expect(analytics.realms).toEqual({
      "6a1c0f6e-0000-4000-8000-000000000001": { can_push: true, expected_end_timestamp: null },
    });
    await fx.drop();
  },
  TIMEOUT_MS,
);

async function chatPeople(fx: Fixture): Promise<[string, string]> {
  const [ada, mara] = [Bun.randomUUIDv7(), Bun.randomUUIDv7()];
  for (const [person, zulipId, name] of [
    [ada, 10, "Ada"],
    [mara, 11, "Mara Okafor"],
  ] as const) {
    await fx
      .pool()
      .unsafe(
        "INSERT INTO omz.chat_accounts (person_id, zulip_user_id, delivery_email, api_key_encrypted) VALUES ($1, $2, $3, '\\x00')",
        [person, zulipId, `${zulipId}@example.com`],
      );
    await addPerson(fx, person, name);
  }
  return [ada, mara];
}

function mention(): Value {
  return {
    user_id: 10,
    user_uuid: "u",
    realm_uuid: "r",
    apns_payload: {
      alert: { title: "#product > Q1 roadmap", subtitle: "Mara Okafor mentioned you:", body: "x" },
      custom: {
        zulip: {
          user_id: 10,
          sender_id: 11,
          sender_email: "11@example.com",
          recipient_type: "stream",
          stream: "product",
          stream_id: 12,
          topic: "Q1 roadmap",
          message_ids: [345],
        },
      },
    },
    gcm_payload: { sender_full_name: "Mara Okafor", content: "Roadmap draft is up in Docs" },
    gcm_options: {},
    android_devices: [],
    apple_devices: ["0a"],
  };
}

test(
  "a_zulip_push_lands_in_the_persons_inbox",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    const [ada, mara] = await chatPeople(fx);
    const auth = await credentials(fx);
    const [status, answer] = await bounce(fx.state, auth, notify(mention()));
    expect(status).toBe(200);
    expect([answer.total_apple_devices, answer.total_android_devices]).toEqual([1, 0]);
    expect(answer.deleted_devices).toEqual({ android_devices: [], apple_devices: [] });
    expect(answer.realm).toEqual({ can_push: true, expected_end_timestamp: null });
    const [, page] = await fx.get(member(ada), "/api/v1/notify/inbox");
    expect(page.unread_count).toBe(1);
    const item = page.items[0];
    expect([item.kind, item.title]).toEqual(["chat.mention", "Mara Okafor"]);
    expect(item.url).toBe("/chat/channel/12/topic/Q1%20roadmap");
    expect(item.actor.id).toBe(mara);
    expect(item.data).toEqual({ message_id: 345, sender_id: 11 });
    const stranger = mention();
    stranger.user_id = 99;
    expect((await bounce(fx.state, auth, notify(stranger)))[0]).toBe(200);
    const garbled = { user_id: 10, apns_payload: { alert: "?" } };
    expect((await bounce(fx.state, auth, notify(garbled)))[0]).toBe(200);
    const [, still] = await fx.get(member(ada), "/api/v1/notify/inbox");
    expect(still.items.length).toBe(1);
    expect((await fx.get(member(mara), "/api/v1/notify/inbox"))[1].unread_count).toBe(0);
    await fx.drop();
  },
  TIMEOUT_MS,
);

function removal(ids: string): Value {
  return { user_id: 10, apns_payload: { custom: { zulip: { event: "remove", zulip_message_ids: ids } } } };
}

test(
  "messages_read_elsewhere_clear_their_notifications",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    const [ada] = await chatPeople(fx);
    const auth = await credentials(fx);
    await bounce(fx.state, auth, notify(mention()));
    const events = await openEvents(fx, member(ada));
    expect(await nextEvent(events)).toBe(unreadEvent(1));
    await bounce(fx.state, auth, notify(removal("1,2")));
    expect((await fx.get(member(ada), "/api/v1/notify/inbox"))[1].unread_count).toBe(1);
    await bounce(fx.state, auth, notify(removal("345")));
    expect(await nextEvent(events)).toBe(unreadEvent(0));
    await fx.drop();
  },
  TIMEOUT_MS,
);

/** A push notify call with the body text as given (JSON numbers past 2^53 kept). */
function raw(body: string): Bounced {
  return { method: "POST", uri: "/api/v1/remotes/push/notify", headers: { "content-type": "application/json" }, body };
}

/** Zulip's removal of messages `ids` for chat user 9007199254740993. */
function remove(ids: string): string {
  return `{"user_id":9007199254740993,"apns_payload":{"custom":{"zulip":{"event":"remove","zulip_message_ids":"${ids}"}}}}`;
}

// Zulip `i64` ids above 2^53 stay exact.
// This test checks request parsing, `person_for_chat_user`, storage and read-elsewhere selection.
test(
  "chat_ids_past_2_53_stay_exact_end_to_end",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    const [ada, near, mara] = [Bun.randomUUIDv7(), Bun.randomUUIDv7(), Bun.randomUUIDv7()];
    // 9007199254740993 as a JS number is 9007199254740992: `near` would get Ada's push if the id were rounded.
    for (const [person, zulipId, name] of [
      [ada, "9007199254740993", "Ada"],
      [near, "9007199254740992", "Near"],
      [mara, "9223372036854775807", "Mara Okafor"],
    ] as const) {
      await fx
        .pool()
        .unsafe(
          "INSERT INTO omz.chat_accounts (person_id, zulip_user_id, delivery_email, api_key_encrypted) VALUES ($1, $2::text::bigint, $3, '\\x00')",
          [person, zulipId, `${name}@example.com`],
        );
      await addPerson(fx, person, name);
    }
    const auth = await credentials(fx);
    const push =
      '{"user_id":9007199254740993,"apns_payload":{"alert":{"title":"#ops > x","subtitle":"","body":"b"},' +
      '"custom":{"zulip":{"recipient_type":"stream","sender_id":9223372036854775807,"stream":"ops",' +
      '"stream_id":9007199254740995,"topic":"x","message_ids":[9007199254740997]}}}}';
    expect((await bounce(fx.state, auth, raw(push)))[0]).toBe(200);
    const rows = await fx
      .pool()
      .unsafe<{ person_id: string; actor_id: string | null; url: string; data: string }[]>(
        "SELECT person_id::text AS person_id, actor_id::text AS actor_id, url, data::text AS data FROM omz.notify_inbox",
      );
    expect(rows.map((row) => [row.person_id, row.actor_id, row.url, row.data])).toEqual([
      [ada, mara, "/chat/channel/9007199254740995/topic/x", '{"sender_id": 9223372036854775807, "message_id": 9007199254740997}'],
    ]);
    await bounce(fx.state, auth, raw(remove("9007199254740996")));
    expect((await fx.get(member(ada), "/api/v1/notify/inbox"))[1].unread_count).toBe(1);
    await bounce(fx.state, auth, raw(remove("9007199254740997")));
    expect((await fx.get(member(ada), "/api/v1/notify/inbox"))[1].unread_count).toBe(0);
    expect((await fx.get(member(near), "/api/v1/notify/inbox"))[1].unread_count).toBe(0);
    await fx.drop();
  },
  TIMEOUT_MS,
);

/** A loopback port nobody listens on right now: bind port 0, read it, let it go. */
async function freePort(): Promise<number> {
  const free = createServer();
  await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
  const { port } = free.address() as { port: number };
  await new Promise<void>((resolve) => free.close(() => resolve()));
  return port;
}

test(
  "the_bouncer_answers_zulip_on_its_address",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    const addr = SocketAddr.of("127.0.0.1", await freePort());
    const stop = new AbortController();
    const server = serveAt(fx.state, addr, stop.signal);
    const auth = await credentials(fx);
    const url = `http://${addr.toString()}/api/v1/remotes/server/register`;
    let answer: number | null = null;
    for (let i = 0; i < 50; i += 1) {
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams([["hostname", "chat.example.com"]]).toString(),
          signal: AbortSignal.timeout(5_000),
        });
        await response.arrayBuffer();
        answer = response.status;
        break;
      } catch {
        await Bun.sleep(100);
      }
    }
    expect(answer).toBe(200);
    stop.abort();
    await server;
    await fx.drop();
  },
  TIMEOUT_MS,
);

// Beyond the Rust tests: the extractors and the method router of the bouncer's own listener.

/** The realms answer for an analytics upload with form body `body`. */
async function analyticsRealms(fx: Fixture, auth: string, body: string): Promise<Value> {
  const [status, answer] = await bounce(fx.state, auth, form("POST", "/api/v1/remotes/server/analytics", body));
  expect(status).toBe(200);
  return answer.realms;
}

const REALM_A = "6a1c0f6e-0000-4000-8000-00000000000a";
const REALM_B = "6a1c0f6e-0000-4000-8000-00000000000b";

test(
  "forms_are_read_as_form_urlencoded_reads_them",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const auth = await credentials(fx);
      const realms = percentEncode(`[{"uuid":"${REALM_A}"}]`);
      const body = `realms=${realms}&&a+b=c%2Bd&flag&bad=%zz%4&x=%FF`;
      expect(await analyticsRealms(fx, auth, body)).toEqual({
        [REALM_A]: { can_push: true, expected_end_timestamp: null },
      });
      expect(await analyticsRealms(fx, auth, "realms=not+json")).toEqual({});
      expect(await analyticsRealms(fx, auth, "")).toEqual({});
    } finally {
      await fx.drop();
    }
  },
  TIMEOUT_MS,
);

test(
  "the_first_realms_field_counts",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const auth = await credentials(fx);
      const first = percentEncode(`[{"uuid":"${REALM_A}"}]`);
      const second = percentEncode(`[{"uuid":"${REALM_B}"}]`);
      expect(await analyticsRealms(fx, auth, `realms=${first}&realms=${second}`)).toEqual({
        [REALM_A]: { can_push: true, expected_end_timestamp: null },
      });
    } finally {
      await fx.drop();
    }
  },
  TIMEOUT_MS,
);

/** Status and media type of an answer. */
function plain(response: Response): [number, string | null] {
  return [response.status, response.headers.get("content-type")];
}

test(
  "bodies_without_their_content_type_are_refused_in_plain_text",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const auth = await credentials(fx);
      const app = router(fx.state);
      const analytics = await app.request("/api/v1/remotes/server/analytics", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: "realms=[]",
      });
      // axum's plain-text rejections: status and media type; the texts follow the library.
      expect(plain(analytics)).toEqual([415, "text/plain; charset=utf-8"]);
      const push = await app.request("/api/v1/remotes/push/notify", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" },
        body: '{"user_id":10}',
      });
      expect(plain(push)).toEqual([415, "text/plain; charset=utf-8"]);
      const missing = await app.request("/api/v1/remotes/push/notify", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: "{}",
      });
      expect(plain(missing)).toEqual([422, "text/plain; charset=utf-8"]);
    } finally {
      await fx.drop();
    }
  },
  TIMEOUT_MS,
);

test(
  "other_methods_answer_405_with_allow_and_credentials_come_first",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const auth = await credentials(fx);
      const app = router(fx.state);
      for (const [method, path, allow] of [
        ["GET", "/api/v1/remotes/push/notify", "POST"],
        ["POST", "/api/v1/remotes/server/analytics/status", "GET,HEAD"],
        ["DELETE", "/api/v1/remotes/server/analytics", "POST"],
      ] as const) {
        const response = await app.request(path, { method, headers: { authorization: auth } });
        expect([method, path, response.status, response.headers.get("allow")]).toEqual([method, path, 405, allow]);
        // The credentials layer wraps the router, so a stranger hears 401 whatever the method.
        const stranger = await app.request(path, { method });
        expect([method, path, stranger.status]).toEqual([method, path, 401]);
      }
    } finally {
      await fx.drop();
    }
  },
  TIMEOUT_MS,
);
