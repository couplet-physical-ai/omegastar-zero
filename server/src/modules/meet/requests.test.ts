// Request bodies and queries follow axum and serde parsing for `meet.*` operations.
// The model has required fields, optional fields that accept missing or null values, defaulted lists, and `deny_unknown_fields`.
// Queries can contain repeated keys.
// Error statuses and codes match axum 0.8.9 with serde_json 1.0.157, serde_urlencoded 0.7.1 and serde_path_to_error 0.1.20.
// Error messages follow the parsing library and are not asserted.
//
// Extractors run before the handler checks permissions, so an anonymous caller tells a body that parsed
// (401 `unauthorized`) from one that did not (400/422) without a database.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";

import { Actor, Config, newId, uuidSimple } from "../../core/index.ts";
import { moduleApp, TempDb, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const ROOM = "/api/v1/meet/rooms/0190f0e8-7c4b-7d2e-9a6b-3f1c2d4e5f60";

/** The routes with no database, every request made by `actor` (default anonymous). */
function anonymous(actor: Actor = Actor.anonymous()): ReturnType<typeof moduleApp> {
  return moduleApp(testState([spec()], { authenticator: () => Promise.resolve(actor) }));
}

/** Returns the status, error code, sorted `error.fields` keys, and message for a request.
 * The actor defaults to anonymous. Message text is included for failure output and follows the parsing library.
 */
async function answer(
  method: string,
  uri: string,
  body?: string,
  actor: Actor = Actor.anonymous(),
): Promise<{ status: number; code: string; fields: string[]; message: string }> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = body;
  }
  const response = await anonymous(actor).request(uri, init);
  const text = await response.text();
  let value: Json = null;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  return {
    status: response.status,
    code: value?.error?.code ?? "",
    fields: Object.keys(value?.error?.fields ?? {}).toSorted(),
    message: value?.error?.message ?? text,
  };
}

const PARSED: [number, string] = [401, "unauthorized"];

async function parsed(method: string, uri: string, body?: string): Promise<void> {
  const got = await answer(method, uri, body);
  expect([got.status, got.code], `${method} ${uri} ${body ?? ""}: ${got.message}`).toEqual(PARSED);
}

/** A refusal: 422 `invalid_body` for a body that does not fit the struct, 400 `bad_request` for a path or query
 * (or JSON syntax), with no `error.fields`. */
async function rejected(
  method: string,
  uri: string,
  body: string | undefined,
  status: number,
  actor: Actor = Actor.anonymous(),
): Promise<void> {
  const got = await answer(method, uri, body, actor);
  expect([got.status, got.code, got.fields], `${method} ${uri} ${body ?? ""}: ${got.message}`).toEqual([
    status,
    status === 422 ? "invalid_body" : "bad_request",
    [],
  ]);
}

describe("requests", () => {
  // ListParams (Query): every field an Option.
  test("rooms_list_takes_every_query_field_as_optional", async () => {
    await parsed("GET", "/api/v1/meet/rooms");
    await parsed("GET", "/api/v1/meet/rooms?status=live&limit=5&cursor=abc&other=1");
  });

  test("rooms_list_names_a_bad_status_or_limit", async () => {
    await rejected("GET", "/api/v1/meet/rooms?status=bogus", undefined, 400);
    await rejected("GET", "/api/v1/meet/rooms?limit=x", undefined, 400);
  });

  test("rooms_list_refuses_a_repeated_query_key", async () => {
    for (const key of ["status", "limit", "cursor"]) {
      const value = key === "status" ? "live" : "1";
      await rejected("GET", `/api/v1/meet/rooms?${key}=${value}&${key}=${value}`, undefined, 400);
    }
  });

  // AuthQuery (Query): `room` required.
  test("auth_needs_a_room", async () => {
    await rejected("GET", "/api/v1/meet/auth", undefined, 400);
    await rejected("GET", "/api/v1/meet/auth?x=1", undefined, 400);
    const response = await anonymous().request("/api/v1/meet/auth?room=standup");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/meetings?join=standup");
  });

  test("auth_refuses_a_repeated_query_key", async () => {
    await rejected("GET", "/api/v1/meet/auth?room=a&room=b", undefined, 400);
  });

  // RoomCreate (Json, deny_unknown_fields): `title` required, the rest Options.
  test("rooms_create_needs_a_title", async () => {
    await rejected("POST", "/api/v1/meet/rooms", "{}", 422);
    await rejected("POST", "/api/v1/meet/rooms", '{"title":null}', 422);
  });

  test("rooms_create_takes_null_for_every_option", async () => {
    await parsed("POST", "/api/v1/meet/rooms", '{"title":"x"}');
    await parsed(
      "POST",
      "/api/v1/meet/rooms",
      '{"title":"x","slug":null,"starts_at":null,"ends_at":null,"guests_allowed":null,"chat_channel":null,"chat_topic":null}',
    );
  });

  test("rooms_create_refuses_unknown_fields", async () => {
    await rejected("POST", "/api/v1/meet/rooms", '{"title":"x","color":"red"}', 422);
  });

  // RoomUpdate (Json, deny_unknown_fields): every field optional; null clears a time.
  test("rooms_update_takes_missing_and_null_fields", async () => {
    await parsed("PATCH", ROOM, "{}");
    await parsed("PATCH", ROOM, '{"title":null,"guests_allowed":null,"starts_at":null,"ends_at":null}');
    await rejected("PATCH", ROOM, '{"x":1}', 422);
  });

  // InviteRequest (Json, deny_unknown_fields): both lists `#[serde(default)]`, not Options.
  test("invite_lists_default_to_empty_but_are_not_nullable", async () => {
    await parsed("POST", `${ROOM}/invite`, "{}");
    await rejected("POST", `${ROOM}/invite`, '{"emails":null}', 422);
    await rejected("POST", `${ROOM}/invite`, '{"people":null}', 422);
  });

  test("invite_names_a_bad_person_id", async () => {
    await rejected("POST", `${ROOM}/invite`, '{"people":["nope"]}', 422);
  });

  // EnableRequest (Option<Json>, deny_unknown_fields): every field an Option; no body at all is the default.
  test("enable_takes_no_body_missing_or_null_fields", async () => {
    await parsed("POST", "/api/v1/meet/enable");
    await parsed("POST", "/api/v1/meet/enable", "{}");
    await parsed("POST", "/api/v1/meet/enable", '{"turn":null,"advertise_ips":null}');
    await rejected("POST", "/api/v1/meet/enable", '{"turn":true,"x":1}', 422);
    await rejected("POST", "/api/v1/meet/enable", '{"advertise_ips":["nope"]}', 422);
  });

  // Axum extracts arguments in this order: State, Actor, then Path, Query or Json.
  // The handler checks permissions after extraction, so invalid paths, queries and bodies win over missing permissions.
  // If both path and body are invalid, the path error comes first.
  test("extractors_answer_before_the_permission_check", async () => {
    const id = newId();
    const reader = Actor.user({ id, email: `${uuidSimple(id)}@example.test`, roles: ["meet:read"] });
    const nobody = Actor.user({ id, email: `${uuidSimple(id)}@example.test`, roles: [] });
    // A missing meet:write (403), a bad body first.
    await rejected("POST", "/api/v1/meet/rooms", "{}", 422, reader);
    // A missing meet:admin (403), a bad body first.
    await rejected("POST", "/api/v1/meet/enable", '{"x":1}', 422, reader);
    // A missing meet:read (403), a bad query first.
    await rejected("GET", "/api/v1/meet/rooms?limit=x", undefined, 400, nobody);
    // A bad path before the permission check, and before a bad body.
    for (const [method, uri, body] of [
      ["GET", "/api/v1/meet/rooms/nope", undefined],
      ["DELETE", "/api/v1/meet/rooms/nope", undefined],
      ["PATCH", "/api/v1/meet/rooms/nope", '{"x":1}'],
      ["POST", "/api/v1/meet/rooms/nope/invite", '{"x":1}'],
    ] as const) {
      await rejected(method, uri, body, 400, nobody);
    }
    // The permission check before anything the handler looks up.
    expect(await answer("PATCH", ROOM, "{}", reader)).toMatchObject({ status: 403, code: "forbidden" });
    expect(await answer("POST", "/api/v1/meet/enable", "{}", reader)).toMatchObject({ status: 403, code: "forbidden" });
  });

  // Responses: plain `Option` fields serialize as null, never absent.
  test("answers_write_every_empty_option_as_null", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const dir = mkdtempSync(pathJoin(tmpdir(), "omz-meet-"));
    const config = Config.default();
    config.dataDir = dir;
    const id = newId();
    const actor = Actor.user({ id, email: `${uuidSimple(id)}@example.test`, roles: ["meet:read", "meet:write"] });
    const state = testState([spec()], { config, authenticator: () => Promise.resolve(actor) });
    await state.attachDb(await temp.connect());
    try {
      const app = moduleApp(state);
      const made = await app.request("/api/v1/meet/rooms", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"title":"Nulls","slug":null,"starts_at":null,"ends_at":null,"guests_allowed":null,"chat_channel":null,"chat_topic":null}',
      });
      expect(made.status).toBe(201);
      const room = (await made.json()) as Json;
      for (const key of ["starts_at", "ends_at", "link", "chat_posted"]) {
        expect(Object.hasOwn(room, key), key).toBe(true);
        expect(room[key], key).toBeNull();
      }
      expect(room.guests_allowed).toBe(true);
      expect(room.slug.startsWith("nulls-")).toBe(true);
      const list = (await (await app.request("/api/v1/meet/rooms")).json()) as Json;
      expect(Object.hasOwn(list, "next_cursor")).toBe(true);
      expect(list.next_cursor).toBeNull();
      expect(Object.hasOwn(list.items[0], "participants")).toBe(true);
      expect(list.items[0].participants).toBeNull();
      const status = (await (await app.request("/api/v1/meet/status")).json()) as Json;
      for (const key of ["domain", "url", "conferences", "participants"]) {
        expect(Object.hasOwn(status, key), key).toBe(true);
        expect(status[key], key).toBeNull();
      }
    } finally {
      await state.db().close();
      await temp.drop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
