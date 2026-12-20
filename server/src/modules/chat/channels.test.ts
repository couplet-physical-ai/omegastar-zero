import { describe, expect, test } from "bun:test";

import { Actor, AppState, Config, newId, settings } from "../../core/index.ts";
import { TempDb, moduleApp } from "../../core/testing.ts";
import { spec } from "./index.ts";
import { storeOwner } from "./storage.ts";

type Seen = [string, number, string, [string, string][]][];

function user(roles: string[]): Actor {
  return Actor.user({ id: newId(), email: "ada@example.com", roles });
}

interface Fixture {
  state: AppState;
  app: ReturnType<typeof moduleApp>;
  seen: Seen;
  /** Every path the mock was asked for, as sent. */
  paths: string[];
  close(): Promise<void>;
}

/** A state on a throwaway database whose Zulip is a mock recording what the routes send it. */
async function stateWithMock(actors: Map<string, Actor>): Promise<Fixture | null> {
  const temp = await TempDb.create();
  if (temp === null) return null;
  const seen: Seen = [];
  const paths: string[] = [];
  const mock = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      paths.push(`${request.method} ${url.pathname}`);
      const auth = request.headers.get("authorization") ?? "";
      const success = { result: "success", msg: "" };
      if (request.method === "GET" && url.pathname === "/api/v1/streams") {
        seen.push(["GET", 0, auth, [...url.searchParams.entries()]]);
        return Response.json({
          ...success,
          streams: [
            { stream_id: 3, name: "general", description: "Everyone", invite_only: false, is_archived: false },
            { stream_id: 9, name: "ops", description: "On call", invite_only: true, is_archived: true },
            { stream_id: 7, name: "launch", description: "", invite_only: false, is_archived: true },
          ],
        });
      }
      const match = /^\/api\/v1\/streams\/(\d+)$/.exec(url.pathname);
      if (match !== null && request.method === "DELETE") {
        seen.push(["DELETE", Number(match[1]), auth, []]);
        return Response.json(success);
      }
      if (match !== null && request.method === "PATCH") {
        seen.push(["PATCH", Number(match[1]), auth, [...new URLSearchParams(await request.text()).entries()]]);
        return Response.json(success);
      }
      return new Response("not found", { status: 404 });
    },
  });
  const config = Config.default();
  config.zulip = { url: `http://127.0.0.1:${mock.port}` };
  const state = AppState.new(config, [spec()], (_state, headers) =>
    Promise.resolve(actors.get(headers.get("x-test-actor") ?? "") ?? Actor.anonymous()),
  );
  await state.attachDb(await temp.connect());
  await settings.set(state.db().pool(), "chat.external_host", "chat.example.test");
  await storeOwner(state, "owner@example.com", "owner-key");
  return {
    state,
    app: moduleApp(state),
    seen,
    paths,
    async close() {
      await state.dbIfAttached()?.close(0);
      await mock.stop(true);
      await temp.drop();
    },
  };
}

function call(app: Fixture["app"], actor: string, method: string, uri: string): Promise<Response> {
  return Promise.resolve(app.request(uri, { method, headers: { "x-test-actor": actor } }));
}

const OWNER = "Basic b3duZXJAZXhhbXBsZS5jb206b3duZXIta2V5";

describe("channels", () => {
  test("admins_list_only_archived_channels_by_name_as_the_owner", async () => {
    const actors = new Map([
      ["member", user(["chat:read", "chat:write"])],
      ["admin", user(["chat:admin"])],
    ]);
    const fixture = await stateWithMock(actors);
    if (fixture === null) return;
    try {
      const uri = "/api/v1/chat-channels/archived";
      expect((await call(fixture.app, "member", "GET", uri)).status).toBe(403);
      expect(fixture.seen).toEqual([]);

      const response = await call(fixture.app, "admin", "GET", uri);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([
        { stream_id: 7, name: "launch", description: "", invite_only: false },
        { stream_id: 9, name: "ops", description: "On call", invite_only: true },
      ]);
      expect(fixture.seen).toEqual([
        [
          "GET",
          0,
          OWNER,
          [
            ["include_all", "true"],
            ["exclude_archived", "false"],
          ],
        ],
      ]);
    } finally {
      await fixture.close();
    }
  });

  test("admins_archive_and_unarchive_channels_as_the_owner_with_an_audit_entry", async () => {
    const actors = new Map([
      ["member", user(["chat:read", "chat:write"])],
      ["admin", user(["chat:admin"])],
    ]);
    const fixture = await stateWithMock(actors);
    if (fixture === null) return;
    try {
      const refused = await call(fixture.app, "member", "DELETE", "/api/v1/chat-channels/7");
      expect(refused.status).toBe(403);
      expect(fixture.seen).toEqual([]);

      expect((await call(fixture.app, "admin", "DELETE", "/api/v1/chat-channels/7")).status).toBe(204);
      expect((await call(fixture.app, "admin", "POST", "/api/v1/chat-channels/7/unarchive")).status).toBe(204);

      expect(fixture.seen).toEqual([
        ["DELETE", 7, OWNER, []],
        ["PATCH", 7, OWNER, [["is_archived", "false"]]],
      ]);
      const actions = await fixture.state
        .db()
        .pool()
        .unsafe("SELECT action, target FROM omz.audit_log WHERE action LIKE 'chat.channel_%' ORDER BY id");
      expect(actions.map((row) => [row["action"], row["target"]])).toEqual([
        ["chat.channel_archive", "chat/channel:7"],
        ["chat.channel_unarchive", "chat/channel:7"],
      ]);
    } finally {
      await fixture.close();
    }
  });

  // `Path<i64>` keeps ids beyond 2^53 exact in the Zulip path and audit record.
  // It also reads `+7` as 7.
  test("channel_ids_beyond_2_53_stay_exact", async () => {
    const fixture = await stateWithMock(new Map([["admin", user(["chat:admin"])]]));
    if (fixture === null) return;
    try {
      const big = "9007199254740993";
      expect((await call(fixture.app, "admin", "DELETE", `/api/v1/chat-channels/${big}`)).status).toBe(204);
      expect((await call(fixture.app, "admin", "POST", "/api/v1/chat-channels/%2B7/unarchive")).status).toBe(204);
      expect(fixture.paths).toEqual([`DELETE /api/v1/streams/${big}`, "PATCH /api/v1/streams/7"]);
      const rows = await fixture.state
        .db()
        .pool()
        .unsafe(
          "SELECT target, data::text AS data FROM omz.audit_log WHERE action LIKE 'chat.channel_%' ORDER BY id",
        );
      expect(rows.map((row) => [row["target"], row["data"]])).toEqual([
        [`chat/channel:${big}`, `{"stream_id": ${big}}`],
        ["chat/channel:7", '{"stream_id": 7}'],
      ]);
    } finally {
      await fixture.close();
    }
  });
});
