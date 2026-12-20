// Module operations run against a throwaway database.
// Pure room-status and slug tests live beside their implementations in handlers.test.ts.

import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { fileURLToPath } from "node:url";

import { Actor, type AppState, Config, newId, settings, timestampMicros, uuidSimple } from "../../core/index.ts";
import { spec as chatSpec } from "../chat/index.ts";
import { storeAccount } from "../chat/storage.ts";
import { TempDb, moduleApp, testState } from "../../core/testing.ts";
import { hostnames } from "../setup/index.ts";
import { MeetError } from "./error.ts";
import { spec } from "./index.ts";
import { Secrets } from "./secrets.ts";
import * as service from "./service.ts";
import { type Caller, type Claims, newClaims, Role, signToken, verifyToken } from "./token.ts";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A test's server: the state, the routes behind an authenticator that answers with `who.actor`, its data dir. */
interface Server {
  state: AppState;
  app: ReturnType<typeof moduleApp>;
  who: { actor: Actor };
  dir: string;
}

function tempDir(): string {
  return mkdtempSync(pathJoin(tmpdir(), "omz-meet-"));
}

/** The server state on a fresh database, with its data directory in `dir`. */
async function attached(temp: TempDb, dir: string): Promise<Server> {
  const config = Config.default();
  config.dataDir = dir;
  return attachedWith(temp, config, dir);
}

async function attachedWith(temp: TempDb, config: Config, dir: string): Promise<Server> {
  const who = { actor: Actor.anonymous() };
  const state = testState([spec()], { config, authenticator: () => Promise.resolve(who.actor) });
  await state.attachDb(await temp.connect());
  return { state, app: moduleApp(state), who, dir };
}

async function finish(server: Server, temp: TempDb): Promise<void> {
  await server.state.db().close();
  await temp.drop();
  rmSync(server.dir, { recursive: true, force: true });
}

function user(id: string, roles: string[]): Actor {
  return Actor.user({ id, email: `${uuidSimple(id)}@example.test`, roles });
}

async function send(server: Server, actor: Actor, method: string, uri: string, body?: unknown): Promise<Response> {
  server.who.actor = actor;
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return server.app.request(uri, init);
}

async function call(
  server: Server,
  actor: Actor,
  method: string,
  uri: string,
  body?: unknown,
): Promise<[number, Json]> {
  const response = await send(server, actor, method, uri, body);
  const text = await response.text();
  let value: Json = null;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  return [response.status, value];
}

async function location(server: Server, actor: Actor, uri: string): Promise<string> {
  const response = await send(server, actor, "GET", uri);
  expect(response.status >= 300 && response.status < 400, `${uri}: ${response.status}`).toBe(true);
  return response.headers.get("location") as string;
}

async function turnOn(server: Server, domain: string): Promise<void> {
  await service.save(server.state, { ...service.Saved.default(), domain });
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** The claims of the token in a join URL. */
async function claimsOf(url: string, dir: string): Promise<Claims> {
  const token = url.slice(url.indexOf("?jwt=") + "?jwt=".length);
  const secrets = Secrets.loadOrCreate(dir);
  return verifyToken(token, secrets.jwt, nowSeconds());
}

function operationIds(doc: Json): Array<[string, string]> {
  const list: Array<[string, string]> = [];
  for (const [path, item] of Object.entries(doc.paths as Record<string, Json>)) {
    for (const method of ["get", "post", "patch", "delete"]) {
      const operation = item[method];
      if (operation !== undefined) {
        list.push([operation.operationId ?? "", `${method.toUpperCase()} ${path}`]);
      }
    }
  }
  list.sort(([a, b], [c, d]) => (a < c ? -1 : a > c ? 1 : b < d ? -1 : b > d ? 1 : 0));
  return list;
}

/** `DateTime::to_rfc3339`: an offset of +00:00 rather than Z. */
function rfc3339(ms: number): string {
  return new Date(ms).toISOString().replace("Z", "+00:00");
}

function slugs(page: Json): string[] {
  return (page.items as Json[]).map((room) => room.slug as string);
}

/** Each room of a page as (slug, participants, status). */
function rooms(page: Json): Array<[string, unknown, string]> {
  return (page.items as Json[]).map((room) => [room.slug, room.participants, room.status]);
}

describe("meet", () => {
  test("the_module_documents_every_meet_operation", () => {
    const doc = spec().openapi() as Json;
    expect(operationIds(doc)).toEqual([
      ["meet.disable", "POST /api/v1/meet/disable"],
      ["meet.enable", "POST /api/v1/meet/enable"],
      ["meet.invite", "POST /api/v1/meet/rooms/{id}/invite"],
      ["meet.join", "POST /api/v1/meet/rooms/{id}/join"],
      ["meet.rooms_create", "POST /api/v1/meet/rooms"],
      ["meet.rooms_delete", "DELETE /api/v1/meet/rooms/{id}"],
      ["meet.rooms_get", "GET /api/v1/meet/rooms/{id}"],
      ["meet.rooms_list", "GET /api/v1/meet/rooms"],
      ["meet.rooms_update", "PATCH /api/v1/meet/rooms/{id}"],
      ["meet.status", "GET /api/v1/meet/status"],
    ]);
    const json = JSON.parse(JSON.stringify(doc));
    expect(json.paths["/api/v1/meet/disable"].post["x-omz-destructive"]).toBe(true);
    expect(json.paths["/api/v1/meet/auth"] ?? null).toBeNull();
    expect(spec().id).toBe("meet");
    expect(spec().name).toBe("Meetings");
    expect(spec().defaultEnabled).toBe(true);
  });

  test("rooms_can_be_made_read_changed_and_deleted_by_their_maker", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const server = await attached(temp, tempDir());
    const [adaId, bobId] = [newId(), newId()];
    const ada = user(adaId, ["meet:read", "meet:write"]);
    const bob = user(bobId, ["meet:read", "meet:write"]);
    const reader = user(newId(), ["meet:read"]);
    const admin = user(newId(), ["admin"]);

    const [madeStatus, made] = await call(server, ada, "POST", "/api/v1/meet/rooms", { title: " Weekly ops " });
    expect(madeStatus, JSON.stringify(made)).toBe(201);
    expect(made.title).toBe("Weekly ops");
    const slug: string = made.slug;
    expect(slug.startsWith("weekly-ops-") && slug.length === "weekly-ops-".length + 6, slug).toBe(true);
    expect(made.created_by).toBe(adaId);
    expect(made.guests_allowed).toBe(true);
    expect(made.link).toBeNull();
    expect(made.chat_posted).toBeNull();
    expect(made.status).toBe("open");
    const id: string = made.id;

    expect((await call(server, reader, "POST", "/api/v1/meet/rooms", { title: "x" }))[0]).toBe(403);
    {
      const [status, body] = await call(server, Actor.anonymous(), "GET", "/api/v1/meet/rooms");
      expect(status, JSON.stringify(body)).toBe(401);
    }

    for (const [body, code, field] of [
      [{ title: "x", slug: "Bad Name" }, "invalid_slug", "slug"],
      [{ title: "" }, "invalid_title", "title"],
      [
        { title: "x", starts_at: "2030-01-01T10:00:00Z", ends_at: "2030-01-01T09:00:00Z" },
        "invalid_schedule",
        "ends_at",
      ],
    ] as const) {
      const [status, reply] = await call(server, ada, "POST", "/api/v1/meet/rooms", body);
      expect(status, JSON.stringify(reply)).toBe(400);
      expect(reply.error.code).toBe(code);
      expect(typeof reply.error.fields[field], JSON.stringify(reply)).toBe("string");
    }
    {
      const [status] = await call(server, ada, "POST", "/api/v1/meet/rooms", { title: "x", color: "red" });
      expect(status >= 400 && status < 500).toBe(true);
    }
    {
      const [status, reply] = await call(server, bob, "POST", "/api/v1/meet/rooms", { title: "Other", slug });
      expect(status, JSON.stringify(reply)).toBe(409);
      expect(reply.error.code).toBe("slug_taken");
    }

    {
      const [status, got] = await call(server, reader, "GET", `/api/v1/meet/rooms/${id}`);
      expect(status).toBe(200);
      expect(got.slug).toBe(slug);
      expect((await call(server, reader, "GET", `/api/v1/meet/rooms/${newId()}`))[0]).toBe(404);
    }

    const path = `/api/v1/meet/rooms/${id}`;
    expect((await call(server, bob, "PATCH", path, { title: "Mine now" }))[0]).toBe(403);
    {
      const [status, changed] = await call(server, ada, "PATCH", path, {
        title: "Weekly ops (Tue)",
        guests_allowed: false,
        starts_at: "2030-01-01T09:00:00Z",
        ends_at: "2030-01-01T10:00:00Z",
      });
      expect(status, JSON.stringify(changed)).toBe(200);
      expect(changed.title).toBe("Weekly ops (Tue)");
      expect(changed.guests_allowed).toBe(false);
      expect(changed.status).toBe("scheduled");
    }
    {
      const [status, reply] = await call(server, ada, "PATCH", path, { ends_at: "2029-12-31T00:00:00Z" });
      expect(status, JSON.stringify(reply)).toBe(400);
    }
    {
      const [status, cleared] = await call(server, admin, "PATCH", path, { starts_at: null });
      expect(status, JSON.stringify(cleared)).toBe(200);
      expect(cleared.starts_at).toBeNull();
      expect(cleared.ends_at).toBe("2030-01-01T10:00:00Z");
      expect(cleared.title).toBe("Weekly ops (Tue)");
      expect(cleared.guests_allowed).toBe(false);
    }

    expect((await call(server, bob, "DELETE", path))[0]).toBe(403);
    expect((await call(server, ada, "DELETE", path))[0]).toBe(204);
    expect((await call(server, ada, "DELETE", path))[0]).toBe(404);
    expect((await call(server, ada, "GET", path))[0]).toBe(404);
    expect((await call(server, ada, "PATCH", path, { title: "back" }))[0]).toBe(404);
    {
      const [status, again] = await call(server, bob, "POST", "/api/v1/meet/rooms", { title: "Again", slug });
      expect(status, JSON.stringify(again)).toBe(201);
    }

    const audit = await server.state
      .db()
      .sql.unsafe<{ action: string }[]>("SELECT action FROM omz.audit_log WHERE action LIKE 'meet.%' ORDER BY id");
    expect(audit.map((row) => row.action)).toEqual([
      "meet.room_create",
      "meet.room_update",
      "meet.room_update",
      "meet.room_delete",
      "meet.room_create",
    ]);
    await finish(server, temp);
  });

  test("lists_page_newest_first_and_filter_by_schedule", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const server = await attached(temp, tempDir());
    const ada = user(newId(), ["meet:write", "meet:read"]);
    const hour = 3_600_000;
    const soon = rfc3339(Date.now() + 2 * hour);
    const gone = rfc3339(Date.now() - hour);
    const longAgo = rfc3339(Date.now() - 3 * hour);
    for (const body of [
      { title: "Open", slug: "open" },
      { title: "Later", slug: "later", starts_at: soon },
      { title: "Done", slug: "done", starts_at: longAgo, ends_at: gone },
    ]) {
      const [status, reply] = await call(server, ada, "POST", "/api/v1/meet/rooms", body);
      expect(status, JSON.stringify(reply)).toBe(201);
    }
    const [, all] = await call(server, ada, "GET", "/api/v1/meet/rooms");
    expect(slugs(all)).toEqual(["done", "later", "open"]);
    expect(all.next_cursor).toBeNull();
    expect(all.items[0].status).toBe("ended");
    expect(all.items[0].participants).toBeNull();
    const [, first] = await call(server, ada, "GET", "/api/v1/meet/rooms?limit=2");
    expect(slugs(first)).toEqual(["done", "later"]);
    const cursor: string = first.next_cursor;
    const [, second] = await call(server, ada, "GET", `/api/v1/meet/rooms?limit=2&cursor=${cursor}`);
    expect(slugs(second)).toEqual(["open"]);
    expect(second.next_cursor).toBeNull();
    const [, scheduled] = await call(server, ada, "GET", "/api/v1/meet/rooms?status=scheduled");
    expect(slugs(scheduled)).toEqual(["later"]);
    const [, ended] = await call(server, ada, "GET", "/api/v1/meet/rooms?status=ended");
    expect(slugs(ended)).toEqual(["done"]);
    const [, live] = await call(server, ada, "GET", "/api/v1/meet/rooms?status=live");
    expect(slugs(live).length).toBe(0);
    expect((await call(server, ada, "GET", "/api/v1/meet/rooms?cursor=nonsense"))[0]).toBe(400);
    await finish(server, temp);
  });

  test("joining_signs_a_token_that_names_the_caller", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const server = await attached(temp, tempDir());
    const dir = server.dir;
    const [adaId, bobId] = [newId(), newId()];
    const ada = user(adaId, ["meet:read", "meet:write"]);
    const bob = user(bobId, ["meet:read", "meet:write"]);
    const [, made] = await call(server, ada, "POST", "/api/v1/meet/rooms", { title: "Planning", slug: "planning" });
    const id: string = made.id;
    const joinPath = `/api/v1/meet/rooms/${id}/join`;

    {
      const [status, reply] = await call(server, ada, "POST", joinPath);
      expect(status, JSON.stringify(reply)).toBe(409);
      expect(reply.error.code).toBe("no_domain");
      expect((reply.error.hint as string).includes("omzero meet enable")).toBe(true);
    }

    await turnOn(server, "work.example.com");
    {
      const [status, link] = await call(server, ada, "POST", joinPath);
      expect(status, JSON.stringify(link)).toBe(200);
      const url: string = link.url;
      expect(url.startsWith("https://meet.work.example.com/planning?jwt="), url).toBe(true);
      expect(link.moderator).toBe(true);
      expect(link.room).toBe("planning");
      const claims = await claimsOf(url, dir);
      expect(claims.room).toBe("planning");
      expect(claims.iss).toBe("omz");
      expect(claims.aud).toBe("jitsi");
      expect(claims.sub).toBe("meet.jitsi");
      expect(claims.exp - claims.iat).toBe(3600);
      const expires = timestampMicros(link.expires_at as string);
      expect(expires > BigInt(Date.now() + 59 * 60_000) * 1000n, link.expires_at).toBe(true);
      expect(claims.context.user.id).toBe(adaId);
      expect(claims.context.user.email).toBe(`${uuidSimple(adaId)}@example.test`);
      expect(claims.context.user.moderator).toBe(true);
      expect(claims.context.features.recording).toBe(false);
    }

    {
      const [status, link] = await call(server, bob, "POST", joinPath);
      expect(status).toBe(200);
      expect(link.moderator).toBe(false);
      const claims = await claimsOf(link.url, dir);
      expect(claims.context.user.id).toBe(bobId);
      expect(claims.context.user.moderator).toBe(false);
    }

    {
      const [status, byName] = await call(server, bob, "POST", "/api/v1/meet/rooms/planning/join");
      expect(status, JSON.stringify(byName)).toBe(200);
      expect(byName.room).toBe("planning");
      expect(byName.moderator).toBe(false);
      const [status2, chatCall] = await call(server, bob, "POST", "/api/v1/meet/rooms/123456789012345/join");
      expect(status2, JSON.stringify(chatCall)).toBe(200);
      expect(chatCall.moderator).toBe(true);
      expect((await call(server, bob, "POST", "/api/v1/meet/rooms/Bad%20Name/join"))[0]).toBe(400);
      expect((await call(server, bob, "POST", `/api/v1/meet/rooms/${newId()}/join`))[0]).toBe(404);
      const [status3, got] = await call(server, bob, "GET", `/api/v1/meet/rooms/${id}`);
      expect(status3).toBe(200);
      expect(got.link).toBe("https://work.example.com/meet/planning");
    }

    const key = Actor.apiKey({ key_id: newId(), owner: bobId, scopes: ["meet:write"] });
    {
      const [status, link] = await call(server, key, "POST", joinPath);
      expect(status, JSON.stringify(link)).toBe(200);
      expect((await claimsOf(link.url, dir)).context.user.id).toBe(bobId);
    }
    {
      const [status, reply] = await call(server, Actor.localRoot(), "POST", joinPath);
      expect(status, JSON.stringify(reply)).toBe(400);
      expect(reply.error.code).toBe("person_required");
    }
    expect((await call(server, user(newId(), ["meet:read"]), "POST", joinPath))[0]).toBe(403);
    await finish(server, temp);
  });

  test("links_send_people_in_as_themselves_guests_by_link_and_others_to_sign_in", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const server = await attached(temp, tempDir());
    const dir = server.dir;
    const adaId = newId();
    const ada = user(adaId, ["meet:read", "meet:write"]);
    const guest = Actor.anonymous();

    expect(await location(server, guest, "/meet/standup")).toBe("/meetings");
    await turnOn(server, "work.example.com");
    const [, closed] = await call(server, ada, "POST", "/api/v1/meet/rooms", {
      title: "Board",
      slug: "board",
      guests_allowed: false,
    });
    const [, open] = await call(server, ada, "POST", "/api/v1/meet/rooms", { title: "Standup", slug: "standup" });
    expect(open.link).toBe("https://work.example.com/meet/standup");

    expect(await location(server, guest, "/meet/standup")).toBe("https://meet.work.example.com/standup");
    expect(await location(server, guest, "/meet/board")).toBe("/meetings?join=board");
    expect(await location(server, guest, "/meet/123456789012345")).toBe(
      "https://meet.work.example.com/123456789012345",
    );
    const mine = await location(server, ada, "/meet/board");
    expect(mine.startsWith("https://meet.work.example.com/board?jwt="), mine).toBe(true);
    expect((await claimsOf(mine, dir)).context.user.id).toBe(adaId);
    const chatCall = await location(server, ada, "/meet/123456789012345");
    expect((await claimsOf(chatCall, dir)).context.user.moderator).toBe(true);

    expect(await location(server, guest, "/api/v1/meet/auth?room=board")).toBe("/meetings?join=board");
    const signed = await location(server, ada, "/api/v1/meet/auth?room=board");
    expect((await claimsOf(signed, dir)).room).toBe("board");

    expect((await call(server, guest, "GET", "/meet/Not%20A%20Room"))[0]).toBe(400);
    expect((await call(server, guest, "GET", "/api/v1/meet/auth?room=..%2Fetc"))[0]).toBe(400);

    const id: string = closed.id;
    expect((await call(server, ada, "DELETE", `/api/v1/meet/rooms/${id}`))[0]).toBe(204);
    expect((await call(server, guest, "GET", "/meet/board"))[0]).toBe(404);
    const [status, reply] = await call(server, ada, "GET", "/meet/board");
    expect(status, JSON.stringify(reply)).toBe(410);
    expect(reply.error.code).toBe("meeting_deleted");
    await finish(server, temp);
  });

  test("invites_return_the_link_and_who_to_send_it_to", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const server = await attached(temp, tempDir());
    const ada = user(newId(), ["meet:read", "meet:write"]);
    const [, made] = await call(server, ada, "POST", "/api/v1/meet/rooms", { title: "Review", slug: "review" });
    const path = `/api/v1/meet/rooms/${made.id as string}/invite`;
    {
      const [status, reply] = await call(server, ada, "POST", path, { emails: ["x@example.test"] });
      expect(status, JSON.stringify(reply)).toBe(409);
    }
    await turnOn(server, "work.example.com");
    const [status, invited] = await call(server, ada, "POST", path, {
      emails: ["guest@example.test"],
      people: [newId()],
    });
    expect(status, JSON.stringify(invited)).toBe(200);
    expect(invited.link).toBe("https://work.example.com/meet/review");
    expect(invited.share_with).toEqual(["guest@example.test"]);
    expect(invited.notified).toEqual([]);
    await finish(server, temp);
  });

  test("turning_meetings_on_needs_an_admin_and_a_running_server", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const server = await attached(temp, tempDir());
    const member = user(newId(), ["meet:read", "meet:write"]);
    expect((await call(server, member, "POST", "/api/v1/meet/enable"))[0]).toBe(403);
    expect((await call(server, member, "POST", "/api/v1/meet/disable"))[0]).toBe(403);
    const admin = user(newId(), ["admin"]);
    {
      const [status, reply] = await call(server, admin, "POST", "/api/v1/meet/enable", {
        turn: true,
        advertise_ips: ["198.51.100.7"],
      });
      expect(status, JSON.stringify(reply)).toBe(503);
    }
    const kept = await service.saved(server.state);
    expect(kept.turn).toBe(true);
    expect(kept.advertise_ips).toEqual(["198.51.100.7"]);
    expect(kept.domain).toBeNull();

    const [status, off] = await call(server, member, "GET", "/api/v1/meet/status");
    expect(status, JSON.stringify(off)).toBe(200);
    expect(off.enabled).toBe(false);
    expect(off.url).toBeNull();
    expect(off.media_port).toBe(10000);
    expect(off.turn).toBe(true);
    expect(off.advice).toEqual([]);
    await turnOn(server, "work.example.com");
    const [, on] = await call(server, admin, "GET", "/api/v1/meet/status");
    expect(on.enabled).toBe(true);
    expect(on.url).toBe("https://meet.work.example.com");
    expect((on.advice as string[]).some((a) => a.includes("UDP port 10000")), JSON.stringify(on)).toBe(true);
    expect(MeetError.noDomain().toOmzError().kind).toBe("domain");
    await finish(server, temp);
  });

  /// The real pod on K3s: run as root on a K3s node with `OMZ_TEST_MEET_LIVE=1` and `node` on the `PATH`.
  /// Uses the namespace `omz` and UDP port 10000.
  test(
    "live_the_pod_lets_daemon_tokens_in_and_keeps_forged_ones_out",
    async () => {
      if (process.env["OMZ_TEST_MEET_LIVE"] === undefined) {
        process.stderr.write("skipped: OMZ_TEST_MEET_LIVE is not set\n");
        return;
      }
      const temp = await TempDb.create();
      if (temp === null) return;
      const server = await attached(temp, tempDir());
      const [adaId, bobId] = [newId(), newId()];
      const ada = user(adaId, ["meet:read", "meet:write"]);
      const bob = user(bobId, ["meet:read", "meet:write"]);
      const admin = user(newId(), ["admin"]);
      const state = server.state;

      await service.turnOn(state, "work.example.com", "127.0.0.1");
      const hosts = await hostnames.list(state);
      const meet = hosts.find((entry: { service: string }) => entry.service === "meet");
      expect(meet).toBeDefined();
      expect(meet?.prefix).toBe("meet");
      const web = meet?.upstream as string;
      {
        const [status, on] = await call(server, admin, "GET", "/api/v1/meet/status");
        expect(status, JSON.stringify(on)).toBe(200);
        expect(on.enabled).toBe(true);
        expect(on.service).toBe("ready");
        expect(on.web).toBe(true);
        expect(on.bridge).toBe(true);
        expect(on.conferences).toBe(0);
      }

      const [, made] = await call(server, ada, "POST", "/api/v1/meet/rooms", {
        title: "Live check",
        slug: "live-check",
      });
      const id: string = made.id;
      const [, mine] = await call(server, ada, "POST", `/api/v1/meet/rooms/${id}/join`);
      const [, theirs] = await call(server, bob, "POST", `/api/v1/meet/rooms/${id}/join`);
      const adaToken = tokenOf(mine.url);
      const bobToken = tokenOf(theirs.url);

      let [code, log] = await probe(web, "live-check", "meet.jitsi", adaToken, "ada");
      expect(code, log).toBe(0);
      expect(log.includes("JOINED live-check@muc.meet.jitsi"), log).toBe(true);
      expect(log.includes("moderator"), log).toBe(true);
      [code, log] = await probe(web, "live-check", "meet.jitsi", bobToken, "bob");
      expect(code, log).toBe(0);

      const forged = await (async () => {
        const caller: Caller = { id: adaId, name: "Mallory", email: "m@example.test" };
        const claims = newClaims(caller, "live-check", Role.Moderator, nowSeconds());
        return await signToken(claims, new TextEncoder().encode("not-the-secret"));
      })();
      [code, log] = await probe(web, "live-check", "meet.jitsi", forged, "mallory");
      expect(code, `a forged token is refused at sign-in: ${log}`).toBe(10);
      [code, log] = await probe(web, "live-check", "meet.jitsi", null, "anon");
      expect(code, `no token is refused on the members' domain: ${log}`).toBe(10);
      [code, log] = await probe(web, "another-room", "meet.jitsi", adaToken, "ada2");
      expect(code, `a token opens only its own room: ${log}`).toBe(13);
      [code, log] = await probe(web, "live-check", "guest.meet.jitsi", null, "guest");
      expect(code, `a guest cannot open a room nobody signed in is in: ${log}`).toBe(11);

      const secrets = Secrets.loadOrCreate(server.dir);
      const expired = await (async () => {
        const caller: Caller = { id: adaId, name: "Ada", email: "" };
        const claims = newClaims(caller, "live-check", Role.Moderator, nowSeconds() - 7200);
        return await signToken(claims, secrets.jwt);
      })();
      [code, log] = await probe(web, "live-check", "meet.jitsi", expired, "late");
      expect(code, `an expired token is refused: ${log}`).toBe(10);

      await service.turnOff(state);
      const after = await hostnames.list(state);
      expect(after.every((entry: { service: string }) => entry.service !== "meet")).toBe(true);
      const [, off] = await call(server, admin, "GET", "/api/v1/meet/status");
      expect(off.enabled).toBe(false);
      expect(off.service).toBe("missing");
      await finish(server, temp);
    },
    { timeout: 900_000 },
  );

  test("rooms_with_people_in_them_list_as_live", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const dir = tempDir();
    const jicofo = fakeJicofo({
      focus_manager: {
        "busy@muc.meet.jitsi": { chat_room: { members: { focus: {}, ada: {}, bob: {} } } },
        "empty@muc.meet.jitsi": { chat_room: { members: { focus: {} } } },
      },
    });
    try {
      const config = Config.default();
      config.dataDir = dir;
      config.runtime.k3s = fakeK3s(dir, jicofo.port as number);
      const server = await attachedWith(temp, config, dir);
      const ada = user(newId(), ["meet:read", "meet:write"]);
      for (const slug of ["busy", "empty", "quiet"]) {
        const [status, reply] = await call(server, ada, "POST", "/api/v1/meet/rooms", { title: slug, slug });
        expect(status, JSON.stringify(reply)).toBe(201);
      }
      const [, before] = await call(server, ada, "GET", "/api/v1/meet/rooms");
      expect(rooms(before).every(([, count]) => count === null)).toBe(true);

      await turnOn(server, "work.example.com");
      const [, all] = await call(server, ada, "GET", "/api/v1/meet/rooms");
      expect(rooms(all)).toEqual([
        ["quiet", 0, "open"],
        ["empty", 0, "open"],
        ["busy", 2, "live"],
      ]);
      const [, live] = await call(server, ada, "GET", "/api/v1/meet/rooms?status=live");
      expect(rooms(live)).toEqual([["busy", 2, "live"]]);
      await finish(server, temp);
    } finally {
      await jicofo.stop(true);
    }
  });

  test("reading_the_status_while_meetings_are_off_changes_nothing_in_the_cluster", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const dir = tempDir();
    const config = Config.default();
    config.dataDir = dir;
    const [program, calls] = recordingK3s(dir);
    config.runtime.k3s = program;
    const server = await attachedWith(temp, config, dir);
    const ada = user(newId(), ["meet:read"]);
    for (let i = 0; i < 2; i++) {
      const [status, reply] = await call(server, ada, "GET", "/api/v1/meet/status");
      expect(status, JSON.stringify(reply)).toBe(200);
      expect(reply).toEqual({
        enabled: false,
        domain: null,
        url: null,
        service: "missing",
        web: false,
        bridge: false,
        conferences: null,
        participants: null,
        media_port: 10000,
        turn: false,
        advertise_ips: [],
        advice: [],
      });
      const [listed] = await call(server, ada, "GET", "/api/v1/meet/rooms");
      expect(listed).toBe(200);
    }
    const made = calls();
    expect(made.length).toBeGreaterThan(0);
    // Reads only: no apply, create, patch, scale, edit or delete reached the cluster.
    const writes = made.filter((argv) => /\b(apply|create|patch|replace|scale|edit|delete|label|annotate)\b/.test(argv));
    expect(writes).toEqual([]);
    await finish(server, temp);
  });

  test("a_link_for_chat_says_whether_it_was_posted", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const server = await attached(temp, tempDir());
    const ada = user(newId(), ["meet:read", "meet:write"]);
    const post = (title: string) =>
      call(server, ada, "POST", "/api/v1/meet/rooms", { title, chat_channel: "general" });
    const [status, early] = await post("No domain yet");
    expect(status, JSON.stringify(early)).toBe(201);
    expect(early.chat_posted).toBe(false);
    await turnOn(server, "work.example.com");
    const [status2, later] = await post("Chat is off");
    expect(status2, JSON.stringify(later)).toBe(201);
    expect(later.chat_posted).toBe(false);
    await finish(server, temp);
  });
});

describe("a client that leaves", () => {
  test("a_link_for_chat_whose_caller_left_is_not_logged", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    // A chat that takes the post and never answers.
    const arrived = Promise.withResolvers<void>();
    const zulip = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch() {
        arrived.resolve();
        return new Promise<Response>(() => {});
      },
    });
    const config = Config.default();
    const dir = tempDir();
    config.dataDir = dir;
    config.zulip = { url: `http://127.0.0.1:${zulip.port}` };
    // Chat's tables hold the person's chat account.
    const who = { actor: Actor.anonymous() };
    const state = testState([spec(), chatSpec()], { config, authenticator: () => Promise.resolve(who.actor) });
    await state.attachDb(await temp.connect());
    const server: Server = { state, app: moduleApp(state), who, dir };
    try {
      const ada = user(newId(), ["meet:read", "meet:write"]);
      await turnOn(server, "work.example.com");
      await settings.set(server.state.db().pool(), "chat.external_host", "chat.example.test");
      await storeAccount(server.state, ada.person() as string, 7n, "ada@example.com", "key");
      server.who.actor = ada;
      const client = new AbortController();
      let log = "";
      const spy = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
        log += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
        return true;
      });
      try {
        const answer = Promise.resolve(
          server.app.request(
            new Request("http://localhost/api/v1/meet/rooms", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ title: "Left early", chat_channel: "general" }),
              signal: client.signal,
            }),
          ),
        ).catch((error: unknown) => error);
        await arrived.promise;
        client.abort();
        await answer;
      } finally {
        spy.mockRestore();
      }
      // axum dropped the handler future of a client that left: no `cannot post the meeting link`.
      expect(log).not.toContain("cannot post the meeting link");
    } finally {
      await finish(server, temp);
      await zulip.stop(true);
    }
  });
});

/** The signalling probe next to this file. */
function probeScript(): string {
  return fileURLToPath(new URL("./xmpp-probe.mjs", import.meta.url));
}

/** Runs the signalling probe against the pod's web port at `web`; its exit code and output. */
async function probe(
  web: string,
  room: string,
  domain: string,
  token: string | null,
  nick: string,
): Promise<[number, string]> {
  const proc = Bun.spawn(["node", probeScript(), `ws://${web}`, room, domain, token ?? "-", nick, "2"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return [proc.signalCode === null ? code : -1, `${stdout}${stderr}`];
}

function tokenOf(url: string): string {
  return url.slice(url.indexOf("?jwt=") + "?jwt=".length);
}

/** Serves Jicofo's `/debug` with `debug` on a free loopback port. */
function fakeJicofo(debug: unknown): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/debug" && request.method === "GET") {
        return Response.json(debug);
      }
      return new Response(null, { status: 404 });
    },
  });
}

/**
 * A `k3s` with nothing in the cluster that logs every call's arguments, one line each; the second value reads
 * them back.
 */
function recordingK3s(dir: string): [string, () => string[]] {
  const log = pathJoin(dir, "k3s-calls.log");
  const script = `#!/bin/sh\necho "$*" >> '${log}'\ncat > /dev/null\n`;
  const path = pathJoin(dir, "k3s");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  const calls = (): string[] =>
    existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "") : [];
  return [path, calls];
}

/** A `k3s` that applies nothing and knows one Service, `omz-meet`, with Jicofo on the loopback at `jicofo`. */
function fakeK3s(dir: string, jicofo: number): string {
  const answer = JSON.stringify({ spec: { clusterIP: "127.0.0.1", ports: [{ name: "jicofo", port: jicofo }] } });
  const script =
    `#!/bin/sh\ncase " $* " in\n  *" service omz-meet "*) echo '${answer}' ;;\n` +
    `  *" namespace omz "*) echo namespace/omz ;;\n  *) cat > /dev/null ;;\nesac\n`;
  const path = pathJoin(dir, "k3s");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
}
