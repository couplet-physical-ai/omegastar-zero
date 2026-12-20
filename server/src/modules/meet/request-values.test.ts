// Meet request schemas preserve Rust wire values. UUIDs become hyphenated lowercase IDs.
// Datetimes become UTC instants at nanosecond precision; PostgreSQL truncates them to microseconds.
// IP addresses use Rust display format. List cursors decode as serde decodes `(DateTime<Utc>, Uuid)`.
// Core's serde layer does not run zod transforms. Its `uuid()`, `datetime()` and `ipAddr()` helpers produce canonical values.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";

import { Actor, Config, deserializeJson, newId, uuidSimple } from "../../core/index.ts";
import { moduleApp, TempDb, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";
import { EnableRequest, InviteRequest, RoomCreate, RoomUpdate } from "./model.ts";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const UPPER = "0190F0E8-7C4B-7D2E-9A6B-3F1C2D4E5F60";
const LOWER = "0190f0e8-7c4b-7d2e-9a6b-3f1c2d4e5f60";

/** A database, a signed-in person with meet:read and meet:write, and the routes. */
async function withRooms(run: (app: ReturnType<typeof moduleApp>) => Promise<void>): Promise<void> {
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
    await run(moduleApp(state));
  } finally {
    await state.db().close();
    await temp.drop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A cursor as `encodeCursor` makes it, around JSON `key`. */
function cursor(key: string): string {
  return Buffer.from(key, "utf8").toString("base64url");
}

function send(app: ReturnType<typeof moduleApp>, method: string, uri: string, body: string): Promise<Response> {
  return Promise.resolve(app.request(uri, { method, headers: { "content-type": "application/json" }, body }));
}

describe("request values", () => {
  test("room_times_are_read_in_utc", () => {
    const created = deserializeJson(
      bytes('{"title":"x","starts_at":"2026-12-19T12:00:00+02:00","ends_at":"2026-12-19T08:30:00.25-01:00"}'),
      RoomCreate,
    );
    expect(created.starts_at).toBe("2026-12-19T10:00:00Z");
    expect(created.ends_at).toBe("2026-12-19T09:30:00.250Z");
    const update = deserializeJson(bytes('{"starts_at":"2026-12-19T12:00:00+02:00","ends_at":null}'), RoomUpdate);
    expect(update.starts_at).toBe("2026-12-19T10:00:00Z");
    expect(update.ends_at).toBeNull();
    expect(deserializeJson(bytes("{}"), RoomUpdate).starts_at).toBeUndefined();
  });

  test("invite_reads_every_uuid_form_as_hyphenated_lower_case", () => {
    const simple = UPPER.replaceAll("-", "");
    const invite = deserializeJson(bytes(`{"people":["${UPPER}","{${UPPER}}","${simple}"]}`), InviteRequest);
    expect(invite.people).toEqual([LOWER, LOWER, LOWER]);
  });

  test("enable_reads_addresses_as_rust_displays_them", () => {
    const enable = deserializeJson(
      bytes('{"advertise_ips":["2001:DB8:0:0:0:0:0:1","::FFFF:192.0.2.1","203.0.113.7"]}'),
      EnableRequest,
    );
    expect(enable.advertise_ips).toEqual(["2001:db8::1", "::ffff:192.0.2.1", "203.0.113.7"]);
  });

  test("postgres_room_times_are_stored_in_utc_truncated_to_microseconds", async () => {
    await withRooms(async (app) => {
      const made = await send(
        app,
        "POST",
        "/api/v1/meet/rooms",
        '{"title":"Offsets","starts_at":"2026-12-19T12:00:00.1234567+02:00","ends_at":"2026-12-19T11:00:00Z"}',
      );
      expect(made.status).toBe(201);
      const room = (await made.json()) as Json;
      expect(room.starts_at).toBe("2026-12-19T10:00:00.123456Z");
      expect(room.ends_at).toBe("2026-12-19T11:00:00Z");
      const changed = await send(
        app,
        "PATCH",
        `/api/v1/meet/rooms/${room.id}`,
        '{"starts_at":"2026-12-19T09:00:00.9999999-02:00","ends_at":null}',
      );
      expect(changed.status).toBe(200);
      const updated = (await changed.json()) as Json;
      expect(updated.starts_at).toBe("2026-12-19T11:00:00.999999Z");
      expect(updated.ends_at).toBeNull();
    });
  });

  test("postgres_schedule_check_compares_to_the_nanosecond", async () => {
    await withRooms(async (app) => {
      const same = await send(
        app,
        "POST",
        "/api/v1/meet/rooms",
        '{"title":"Same","starts_at":"2026-12-19T10:00:00Z","ends_at":"2026-12-19T12:00:00+02:00"}',
      );
      expect(same.status).toBe(400);
      expect(((await same.json()) as Json).error.code).toBe("invalid_schedule");
      // The times differ by one nanosecond, so chrono's `end <= start` check passes.
      // Sqlx truncates both to the same microsecond. The table CHECK then rejects the row with 500 database_error.
      const sameMicro = await send(
        app,
        "POST",
        "/api/v1/meet/rooms",
        '{"title":"Apart","starts_at":"2026-12-19T10:00:00.000000001Z","ends_at":"2026-12-19T10:00:00.000000002Z"}',
      );
      expect(sameMicro.status).toBe(500);
      expect(((await sameMicro.json()) as Json).error.code).toBe("database_error");
      // A microsecond apart after truncation: the room is made, with the times as sqlx stored them.
      const apart = await send(
        app,
        "POST",
        "/api/v1/meet/rooms",
        '{"title":"Apart","starts_at":"2026-12-19T10:00:00.000000999Z","ends_at":"2026-12-19T10:00:00.000001001Z"}',
      );
      expect(apart.status).toBe(201);
      const made = (await apart.json()) as Json;
      expect(made.starts_at).toBe("2026-12-19T10:00:00Z");
      expect(made.ends_at).toBe("2026-12-19T10:00:00.000001Z");
    });
  });

  test("postgres_list_cursor_is_read_as_serde_reads_its_key", async () => {
    await withRooms(async (app) => {
      const ok = await app.request(`/api/v1/meet/rooms?cursor=${cursor(`["2026-12-19T12:00:00+02:00","${UPPER}"]`)}`);
      expect(ok.status).toBe(200);
      const bad = await app.request(`/api/v1/meet/rooms?cursor=${cursor('["2026-12-19T10:00:00Z","nope"]')}`);
      // Refused: 400 `invalid_cursor` with no `error.fields`; the message text follows the parsing library.
      const badError = ((await bad.json()) as Json).error;
      expect([bad.status, badError.code, Object.keys(badError.fields ?? {})]).toEqual([400, "invalid_cursor", []]);
      const short = await app.request(`/api/v1/meet/rooms?cursor=${cursor('["2026-12-19T10:00:00Z"]')}`);
      const shortError = ((await short.json()) as Json).error;
      expect([short.status, shortError.code, Object.keys(shortError.fields ?? {})]).toEqual([400, "invalid_cursor", []]);
    });
  });
});
