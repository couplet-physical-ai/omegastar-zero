// Tests axum and serde request parsing for every module schema (Json and Query), without a database.
// Invalid body or query data fails before the handler; valid body data reaches it, where an anonymous caller gets 401.
// Assertions cover status, error code and `error.fields` keys. Message text follows the parsing library and is not pinned.

import { expect, test } from "bun:test";

import { Actor } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";

/** Status, error code and sorted `error.fields` keys of an answer (code and keys undefined when absent). */
type Outcome = [number, string | undefined, string[] | undefined];

/** The anonymous caller's answer: status, error code and field keys, if any. */
async function call(method: string, uri: string, body?: string, actor: Actor = Actor.anonymous()): Promise<Outcome> {
  const state = testState([spec()], { authenticator: fixedAuthenticator(actor) });
  const headers: Record<string, string> = body === undefined ? {} : { "content-type": "application/json" };
  const response = await moduleApp(state).request(uri, { method, headers, body });
  const text = await response.text();
  let error: { code?: string; fields?: Record<string, unknown> } | undefined;
  try {
    error = (JSON.parse(text) as { error?: { code?: string; fields?: Record<string, unknown> } }).error;
  } catch {
    error = undefined;
  }
  const fields = error?.fields === undefined ? undefined : Object.keys(error.fields).toSorted();
  return [response.status, error?.code, fields];
}

/** A body serde refused as data (missing or unknown field, wrong type or variant): 422, no field keys. */
const INVALID_BODY: Outcome = [422, "invalid_body", undefined];
/** A body, path or query that does not parse: 400, no field keys. */
const BAD_REQUEST: Outcome = [400, "bad_request", undefined];

// RegisterDevice: platform, token, bundle_id, environment required; name: Option<String>; deny_unknown_fields.

const DEVICE = '"platform":"ios","token":"AB01","bundle_id":"app"';

test("register_device_needs_every_required_field", async () => {
  const body = `{${DEVICE}}`;
  expect(await call("POST", "/api/v1/notify/devices", body)).toEqual(INVALID_BODY);
  const noToken = '{"platform":"ios","bundle_id":"app","environment":"sandbox"}';
  expect(await call("POST", "/api/v1/notify/devices", noToken)).toEqual(INVALID_BODY);
});

test("register_device_takes_a_null_or_missing_name", async () => {
  for (const name of [',"name":null', ""]) {
    const body = `{${DEVICE},"environment":"sandbox"${name}}`;
    expect([name, (await call("POST", "/api/v1/notify/devices", body))[0]]).toEqual([name, 401]);
  }
});

test("register_device_refuses_unknown_fields_and_bad_enums", async () => {
  const unknown = `{${DEVICE},"environment":"sandbox","color":"red"}`;
  expect(await call("POST", "/api/v1/notify/devices", unknown)).toEqual(INVALID_BODY);
  const variant = `{${DEVICE},"environment":"staging"}`;
  expect(await call("POST", "/api/v1/notify/devices", variant)).toEqual(INVALID_BODY);
  // serde_json reads a unit enum from a string or a map only; anything else is a syntax error (400).
  const number = `{${DEVICE},"environment":1}`;
  expect(await call("POST", "/api/v1/notify/devices", number)).toEqual(BAD_REQUEST);
  const nullName = `{${DEVICE},"environment":"sandbox","name":7}`;
  expect(await call("POST", "/api/v1/notify/devices", nullName)).toEqual(INVALID_BODY);
});

// ReadInput: ids: Option<Vec<Uuid>>, #[serde(default)] all: bool; deny_unknown_fields. No required field.

test("read_input_takes_null_or_missing_ids_and_a_missing_all", async () => {
  for (const body of ["{}", '{"ids":null}', '{"ids":null,"all":true}', '{"all":false}']) {
    expect([body, (await call("POST", "/api/v1/notify/inbox/read", body))[0]]).toEqual([body, 401]);
  }
});

test("read_input_all_is_no_option", async () => {
  const body = '{"all":null}';
  expect(await call("POST", "/api/v1/notify/inbox/read", body)).toEqual(INVALID_BODY);
  const ids = '{"ids":["nope"]}';
  expect(await call("POST", "/api/v1/notify/inbox/read", ids)).toEqual(INVALID_BODY);
});

// Preferences: #[serde(default, deny_unknown_fields)]; quiet_hours: Option<QuietHours> (start, end, tz required).

test("preferences_take_null_or_missing_quiet_hours_and_missing_switches", async () => {
  for (const body of ["{}", '{"quiet_hours":null}', '{"docs":false}']) {
    expect([body, (await call("PUT", "/api/v1/notify/preferences", body))[0]]).toEqual([body, 401]);
  }
});

test("quiet_hours_need_every_field_and_switches_are_no_options", async () => {
  const body = '{"quiet_hours":{"start":"22:00","end":"07:00"}}';
  expect(await call("PUT", "/api/v1/notify/preferences", body)).toEqual(INVALID_BODY);
  const docs = '{"docs":null}';
  expect(await call("PUT", "/api/v1/notify/preferences", docs)).toEqual(INVALID_BODY);
});

// ApnsInput: team_id, key_id, bundle_id, environment required; key_p8: Option<String>; deny_unknown_fields.

const APNS = '"team_id":"T","key_id":"K","bundle_id":"app"';

test("apns_input_needs_every_required_field", async () => {
  const body = `{${APNS}}`;
  expect(await call("PUT", "/api/v1/notify/apns", body)).toEqual(INVALID_BODY);
});

test("apns_input_takes_a_null_or_missing_key", async () => {
  for (const key of [',"key_p8":null', ""]) {
    const body = `{${APNS},"environment":"production"${key}}`;
    expect([key, (await call("PUT", "/api/v1/notify/apns", body))[0]]).toEqual([key, 401]);
  }
});

// SendInput: to, title, url required; #[serde(default)] subtitle/actor/thread (Option), body (String),
// data (Value); deny_unknown_fields.

test("send_input_needs_every_required_field", async () => {
  const body = '{"to":[],"title":"t"}';
  expect(await call("POST", "/api/v1/notify/send", body)).toEqual(INVALID_BODY);
  const noTo = '{"title":"t","url":"/x"}';
  expect(await call("POST", "/api/v1/notify/send", noTo)).toEqual(INVALID_BODY);
});

test("send_input_takes_null_or_missing_options_and_data", async () => {
  for (const extra of ["", ',"subtitle":null,"actor":null,"thread":null,"data":null', ',"data":1.0']) {
    const body = `{"to":[],"title":"t","url":"/x"${extra}}`;
    expect([extra, (await call("POST", "/api/v1/notify/send", body))[0]]).toEqual([extra, 401]);
  }
});

test("send_input_body_is_no_option", async () => {
  const body = '{"to":[],"title":"t","url":"/x","body":null}';
  expect(await call("POST", "/api/v1/notify/send", body)).toEqual(INVALID_BODY);
});

// Query<InboxQuery>: unread: Option<bool>, limit: Option<u32>, cursor: Option<String>.

test("inbox_query_fields_are_optional_and_unknown_keys_ignored", async () => {
  for (const query of ["", "?unread=true&limit=5&cursor=x", "?other=1"]) {
    expect([query, (await call("GET", `/api/v1/notify/inbox${query}`))[0]]).toEqual([query, 401]);
  }
});

test("inbox_query_values_are_parsed_as_serde_urlencoded_did", async () => {
  expect(await call("GET", "/api/v1/notify/inbox?unread=yes")).toEqual(BAD_REQUEST);
  expect(await call("GET", "/api/v1/notify/inbox?limit=-1")).toEqual(BAD_REQUEST);
});

test("a_repeated_inbox_query_key_is_a_duplicate_field", async () => {
  for (const key of ["unread", "limit", "cursor"]) {
    const value = key === "unread" ? "true" : "1";
    const outcome = await call("GET", `/api/v1/notify/inbox?${key}=${value}&${key}=${value}`);
    expect([key, outcome]).toEqual([key, BAD_REQUEST]);
  }
});

// Methods: the server's router answers a known path with another method as axum's `MethodRouter`.

test("other_methods_answer_405_with_allow", async () => {
  const state = testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) });
  // Loaded here: the whole server's router pulls in every module and its dependencies.
  const { router } = await import("../../server/router.ts");
  const app = router(state);
  for (const [method, path, allow] of [
    ["PUT", "/api/v1/notify/devices", "POST,GET,HEAD"],
    ["GET", "/api/v1/notify/devices/0190d3a8-0000-7000-8000-000000000000", "DELETE"],
    ["POST", "/api/v1/notify/inbox", "GET,HEAD"],
    ["GET", "/api/v1/notify/inbox/read", "POST"],
    ["POST", "/api/v1/notify/events", "GET,HEAD"],
    ["POST", "/api/v1/notify/preferences", "GET,HEAD,PUT"],
    ["POST", "/api/v1/notify/apns", "GET,HEAD,PUT,DELETE"],
    ["GET", "/api/v1/notify/test", "POST"],
    ["GET", "/api/v1/notify/send", "POST"],
  ] as const) {
    const response = await app.request(path, { method });
    expect([method, path, response.status, response.headers.get("allow")]).toEqual([method, path, 405, allow]);
  }
});

// Axum ran Path, Query and Json extractors in argument order before the handler's permission checks.
// Invalid body, path or query data takes precedence over a missing permission.

test("extractor_rejections_come_before_permission_checks", async () => {
  const keyWithout = Actor.apiKey({ key_id: Bun.randomUUIDv7(), owner: Bun.randomUUIDv7(), scopes: [] });
  for (const actor of [Actor.anonymous(), keyWithout]) {
    const kind = String(actor.data.kind);
    // Statuses and codes: the order is what this test is about.
    const apns = await call("PUT", "/api/v1/notify/apns", `{${APNS}}`, actor);
    expect([kind, apns]).toEqual([kind, INVALID_BODY]);
    const send = await call("POST", "/api/v1/notify/send", '{"title":"t","url":"/x"}', actor);
    expect([kind, send]).toEqual([kind, INVALID_BODY]);
    const [status] = await call("POST", "/api/v1/notify/inbox/read", "{", actor);
    expect([kind, status]).toEqual([kind, 400]);
    const [bad] = await call("DELETE", "/api/v1/notify/devices/nope", undefined, actor);
    expect([kind, bad]).toEqual([kind, 400]);
    const [query] = await call("GET", "/api/v1/notify/inbox?limit=x", undefined, actor);
    expect([kind, query]).toEqual([kind, 400]);
    // Without a JSON content type `Json` refuses first, whoever asks.
    const state = testState([spec()], { authenticator: fixedAuthenticator(actor) });
    const plain = await moduleApp(state).request("/api/v1/notify/devices", { method: "POST", body: "{}" });
    expect([kind, plain.status]).toEqual([kind, 415]);
  }
  // With a body serde takes, the permission check answers: 401 anonymous, 403 for a key without the scope.
  const ok = `{${APNS},"environment":"production"}`;
  expect((await call("PUT", "/api/v1/notify/apns", ok, keyWithout))[0]).toBe(403);
  expect((await call("PUT", "/api/v1/notify/apns", ok))[0]).toBe(401);
});
