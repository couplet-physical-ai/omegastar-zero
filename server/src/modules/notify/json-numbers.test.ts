// Notify preserves serde_json number forms: `1.0` stays a float and large integers stay exact.
// This applies to inbox and send data, push payloads, preferences and the bouncer's `user_id`.
// Core passes these values as `F64` instances or raw JSON, not plain numbers.

import { expect, test } from "bun:test";

import { Actor, parseJson, SerdeError } from "../../core/index.ts";
import { moduleApp } from "../../core/testing.ts";
import { router, zulipEnv } from "./bouncer.ts";
import { Kind, Notification, spec } from "./index.ts";
import { deserializePreferences, isJsonObject } from "./model.ts";
import { apnsPayload } from "./payload.ts";
import { addPerson, Fixture, member } from "./notify.test.ts";

const TIMEOUT_MS = 60_000;
const BIG = "12345678901234567890";

/** A request with a body sent as written, so `1.0` reaches the server as `1.0`. */
function raw(fx: Fixture, actor: Actor, method: string, uri: string, body?: string): Promise<Response> {
  const headers: Record<string, string> = { "x-test-actor": JSON.stringify(actor.data) };
  if (body !== undefined) headers["content-type"] = "application/json";
  return Promise.resolve(moduleApp(fx.state, [spec()]).request(uri, { method, headers, body }));
}

test("numbers_as_parse_json_holds_them_are_no_maps", () => {
  expect(isJsonObject(parseJson("1.0"))).toBe(false);
  expect(isJsonObject(parseJson(BIG))).toBe(false);
  expect(isJsonObject(parseJson("{}"))).toBe(true);
});

/** `Preferences` read from `text` as `serde_json::from_value` read a stored value: `ok`, `refused` (a serde error)
 * or any other error's text. The serde message follows the library and is not pinned here. */
function read(text: string): string {
  try {
    deserializePreferences(parseJson(text));
    return "ok";
  } catch (error) {
    return error instanceof SerdeError ? "refused" : String(error);
  }
}

/** A module notification with `data`. */
function note(data: unknown): Notification {
  return { ...Notification.new(Kind.Module, "t", "b", "/x"), data };
}

test("a_stored_float_in_the_preferences_is_a_serde_error", () => {
  expect(read('{"chat_direct":1.0}')).toBe("refused");
  expect(read('{"quiet_hours":1.0}')).toBe("refused");
  expect(read('{"chat_direct":false,"quiet_hours":null}')).toBe("ok");
  expect(read('{"server":false,"x":1}')).toBe("refused");
  expect(read(BIG)).toBe("refused");
});

test("push_payloads_carry_data_maps_only", () => {
  expect(JSON.stringify(apnsPayload("i", note(parseJson("1.0")), 0))).not.toContain('"data"');
  expect(JSON.stringify(apnsPayload("i", note(parseJson(BIG)), 0))).not.toContain('"data"');
  const kept = JSON.stringify(apnsPayload("i", note(parseJson(`{"big":${BIG},"ratio":1.0}`)), 0));
  expect(kept).toContain(`"data":{"big":${BIG},"ratio":1.0}`);
});

test(
  "stored_inbox_data_keeps_floats_and_big_integers",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const person = Bun.randomUUIDv7();
      await fx
        .pool()
        .unsafe(
          "INSERT INTO omz.notify_inbox (id, person_id, kind, title, body, url, data) " +
            `VALUES ($1, $2, 'test', 'Hello', 'b', '/x', '{"big": ${BIG}, "ratio": 1.0, "zero": 0.0}'::jsonb)`,
          [Bun.randomUUIDv7(), person],
        );
      const response = await raw(fx, member(person), "GET", "/api/v1/notify/inbox");
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(`"data":{"big":${BIG},"ratio":1.0,"zero":0.0}`);
    } finally {
      await fx.drop();
    }
  },
  TIMEOUT_MS,
);

test(
  "a_stored_float_in_the_preferences_answers_internal_error",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const person = Bun.randomUUIDv7();
      await fx
        .pool()
        .unsafe("INSERT INTO omz.notify_preferences (person_id, value) VALUES ($1, '{\"chat_direct\": 1.0}'::jsonb)", [
          person,
        ]);
      const response = await raw(fx, member(person), "GET", "/api/v1/notify/preferences");
      expect(response.status).toBe(500);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("internal_error");
    } finally {
      await fx.drop();
    }
  },
  TIMEOUT_MS,
);

test(
  "sent_data_keeps_floats_and_big_integers_and_a_number_is_no_map",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const person = Bun.randomUUIDv7();
      await addPerson(fx, person, "Ada Lovelace");
      const sender = Actor.apiKey({ key_id: Bun.randomUUIDv7(), owner: Bun.randomUUIDv7(), scopes: ["notify:send"] });
      const send = async (data: string): Promise<string> => {
        const body = `{"to":["${person}"],"title":"Hi","url":"/x","data":${data}}`;
        const response = await raw(fx, sender, "POST", "/api/v1/notify/send", body);
        expect(response.status).toBe(200);
        const sent = (await response.json()) as { items: { id: string }[] };
        const id = sent.items[0]?.id as string;
        const rows = await fx.pool().unsafe<{ data: string }[]>(
          "SELECT data::text AS data FROM omz.notify_inbox WHERE id = $1",
          [id],
        );
        return rows[0]?.data as string;
      };
      const map = await send(`{"ratio":1.0,"big":${BIG},"n":2}`);
      expect(map).toContain('"ratio": 1.0');
      expect(map).toContain(`"big": ${BIG}`);
      expect(map).toContain('"n": 2');
      // `other => {"value": other}`: a float is no map, though core holds it as a JS object.
      const float = await send("1.0");
      expect(float).toContain('"value": 1.0');
      expect(float).not.toContain('"value": {');
      const big = await send(BIG);
      expect(big).toContain(`"value": ${BIG}`);
    } finally {
      await fx.drop();
    }
  },
  TIMEOUT_MS,
);

test(
  "the_bouncer_refuses_a_float_user_id_and_reads_a_big_one",
  async () => {
    const fx = await Fixture.create();
    if (fx === null) return;
    try {
      const env = await zulipEnv(fx.state);
      const value = (key: string): string => env.find(([k]) => k === key)?.[1] as string;
      const auth = `Basic ${Buffer.from(`${value("SECRETS_zulip_org_id")}:${value("SECRETS_zulip_org_key")}`).toString("base64")}`;
      const post = (body: string): Promise<Response> =>
        Promise.resolve(
          router(fx.state).request("/api/v1/remotes/push/notify", {
            method: "POST",
            headers: { authorization: auth, "content-type": "application/json" },
            body,
          }),
        );
      const float = await post('{"user_id":7.0}');
      // axum's plain-text JSON rejection: status and media type; the text follows the library.
      expect([float.status, float.headers.get("content-type")]).toEqual([422, "text/plain; charset=utf-8"]);
      expect((await post('{"user_id":7}')).status).toBe(200);
      expect((await post('{"user_id":9007199254740993}')).status).toBe(200);
    } finally {
      await fx.drop();
    }
  },
  TIMEOUT_MS,
);
