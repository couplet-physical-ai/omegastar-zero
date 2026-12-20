// Meetings through the generated `omzero meet` commands and the MCP tools, on the real module.
// Skips when `OMZ_TEST_DATABASE_URL` is unset.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { Actor, AppState, Config, module, OmzError, settings, type Authenticator } from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import { spec as mcpSpec } from "../../modules/mcp/index.ts";
import { spec as meetSpec, token } from "../../modules/meet/index.ts";
import { router } from "../../server/index.ts";
import {
  Command,
  debugArgs,
  handlerOf,
  Listener,
  lossy,
  nowV7,
  uuidFromU128,
  type Value,
} from "./support-modules/harness.ts";

const ADA = uuidFromU128(0xadan);
const BOB = uuidFromU128(0xb0bn);

/// A whole meet test may run a dozen `omzero` processes.
const TIMEOUT_MS = 300_000;

/// `omz_k_ada` and `omz_k_bob` are two people's keys that may read and make meetings.
const authenticate: Authenticator = (_state: AppState, headers: Headers): Promise<Actor> => {
  let owner: string | undefined;
  const value = headers.get("authorization");
  if (value === "Bearer omz_k_ada") owner = ADA;
  else if (value === "Bearer omz_k_bob") owner = BOB;
  else if (value !== null) return Promise.reject(OmzError.unauthorized());
  else owner = undefined;
  const actor =
    owner === undefined
      ? Actor.anonymous()
      : Actor.apiKey({ key_id: nowV7(), owner, scopes: ["meet:read", "meet:write"] });
  return Promise.resolve(actor);
};

class Server {
  private constructor(
    readonly url: string,
    readonly data: string,
    private readonly db: TempDb,
    private readonly listener: Listener,
  ) {}

  /// Meetings and MCP on a new database, with meetings on under `work.example.com`.
  static async start(): Promise<Server | undefined> {
    const db = await TempDb.create();
    if (db === null) {
      return undefined;
    }
    const data = mkdtempSync(join(tmpdir(), "omz-meet-"));
    let listener: Listener | undefined;
    try {
      const config = Config.default();
      config.dataDir = data;
      const state = AppState.new(config, [meetSpec(), mcpSpec()], authenticate);
      await state.attachDb(await db.connect());
      await module.setState(state, "meet", "enabled");
      const pool = state.db().pool();
      await settings.set(pool, "meet.state", { domain: "work.example.com" });
      listener = Listener.bind("127.0.0.1", 0);
      const url = `http://${listener.localAddr()}`;
      listener.serve(handlerOf(await router(state)));
      return new Server(url, data, db, listener);
    } catch (error) {
      // A start that fails halfway leaves no database or directory behind (Rust: the test panics, its TempDir drops).
      await listener?.stop();
      await db.drop();
      rmSync(data, { recursive: true, force: true });
      throw error;
    }
  }

  async stop(): Promise<void> {
    await this.listener.stop();
    await this.db.drop();
    rmSync(this.data, { recursive: true, force: true });
  }

  /// `omzero --json <args>` with `key`; its parsed output, or null when it printed nothing.
  async omzero(home: string, key: string, args: string[]): Promise<Value> {
    const command = new Command()
      .arg("--json")
      .args(args)
      .env("HOME", home)
      .env("XDG_CONFIG_HOME", join(home, "config"))
      .env("XDG_CACHE_HOME", join(home, "cache"))
      .env("OMZ_URL", this.url)
      .env("OMZ_API_KEY", key)
      .envRemove("OMZ_PROFILE")
      .envRemove("OMZ_FINGERPRINT");
    const output = await command.output();
    expect(output.success, `${debugArgs(args)}: ${lossy(output.stderr)}`).toBe(true);
    const stdout = lossy(output.stdout);
    if (stdout.trim() === "") {
      return null;
    }
    return JSON.parse(stdout);
  }

  /// One MCP request with `key`; the JSON-RPC reply.
  async mcp(key: string, method: string, params: Value): Promise<Value> {
    const body = { jsonrpc: "2.0", id: 1, method, params };
    const answer = await fetch(`${this.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify(body),
    });
    const text = await answer.text();
    const messages = [
      ...text
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length)),
      text,
    ];
    for (const message of messages) {
      try {
        return JSON.parse(message.trim());
      } catch {
        // not JSON: the next one
      }
    }
    return null;
  }

  /// What an MCP tool answered.
  async tool(key: string, name: string, args: Value): Promise<Value> {
    const reply = await this.mcp(key, "tools/call", { name, arguments: args });
    expect(reply?.result?.isError, JSON.stringify(reply)).toBe(false);
    return reply.result.structuredContent ?? null;
  }

  /// The claims of the token in a join link, checked against the server's own secret.
  async claims(link: Value): Promise<token.Claims> {
    const url: string = link.url;
    const at = url.indexOf("?jwt=");
    expect(at).toBeGreaterThanOrEqual(0);
    const room = url.slice(0, at);
    const jwt = url.slice(at + "?jwt=".length);
    expect(room.startsWith("https://meet.work.example.com/"), url).toBe(true);
    const secrets = JSON.parse(readFileSync(join(this.data, "meet/secrets.json"), "utf8"));
    const secret: string = secrets.jwt;
    const now = Math.floor(Date.now() / 1000);
    return await token.verifyToken(jwt, new TextEncoder().encode(secret), now);
  }
}

test(
  "the_command_makes_reads_changes_and_joins_a_room_as_its_caller",
  async () => {
    const server = await Server.start();
    if (server === undefined) {
      return;
    }
    const home = mkdtempSync(join(tmpdir(), "omz-home-"));
    try {
      const made = await server.omzero(home, "omz_k_ada", [
        "meet",
        "rooms-create",
        "--data",
        `{"title":"Weekly ops","slug":"weekly-ops"}`,
      ]);
      expect(made.slug).toEqual("weekly-ops");
      expect(made.created_by).toEqual(ADA);
      expect(made.link).toEqual("https://work.example.com/meet/weekly-ops");
      const id: string = made.id;

      const read = await server.omzero(home, "omz_k_bob", ["meet", "rooms-get", id]);
      expect(read.title).toEqual("Weekly ops");
      expect(read.status).toEqual("open");

      const changed = await server.omzero(home, "omz_k_ada", [
        "meet",
        "rooms-update",
        id,
        "--data",
        `{"title":"Weekly ops (Tue)","guests_allowed":false}`,
      ]);
      expect(changed.title).toEqual("Weekly ops (Tue)");
      expect(changed.guests_allowed).toEqual(false);
      let listed = await server.omzero(home, "omz_k_bob", ["meet", "rooms-list"]);
      expect(listed.items[0].title).toEqual("Weekly ops (Tue)");

      const bob = await server.omzero(home, "omz_k_bob", ["meet", "join", id]);
      let claims = await server.claims(bob);
      expect(claims.room).toEqual("weekly-ops");
      expect(claims.context.user.id).toEqual(BOB);
      expect(claims.context.user.moderator).toBe(false);
      const ada = await server.omzero(home, "omz_k_ada", ["meet", "join", id]);
      claims = await server.claims(ada);
      expect(claims.context.user.id).toEqual(ADA);
      expect(claims.context.user.moderator).toBe(true);

      const status = await server.omzero(home, "omz_k_bob", ["meet", "status"]);
      expect(status.enabled).toEqual(true);
      expect(status.url).toEqual("https://meet.work.example.com");
      await server.omzero(home, "omz_k_ada", ["meet", "rooms-delete", id]);
      listed = await server.omzero(home, "omz_k_bob", ["meet", "rooms-list"]);
      expect(listed.items).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await server.stop();
    }
  },
  TIMEOUT_MS,
);

test(
  "mcp_tools_make_read_change_and_join_a_room_as_their_caller",
  async () => {
    const server = await Server.start();
    if (server === undefined) {
      return;
    }
    try {
      const listed = await server.mcp("omz_k_ada", "tools/list", {});
      const tools: Value[] = listed.result.tools;
      expect(Array.isArray(tools)).toBe(true);
      const tool = (name: string): Value => {
        const found = tools.find((candidate) => candidate.name === name);
        if (found === undefined) throw new Error(`no tool ${name}`);
        return structuredClone(found);
      };
      for (const name of [
        "meet_rooms_list",
        "meet_rooms_get",
        "meet_rooms_create",
        "meet_rooms_update",
        "meet_join",
        "meet_invite",
        "meet_enable",
      ]) {
        tool(name);
      }
      expect(tool("meet_rooms_delete").annotations?.destructiveHint).toEqual(true);
      expect(tool("meet_disable").annotations?.destructiveHint).toEqual(true);
      expect(tool("meet_status").annotations?.readOnlyHint).toEqual(true);
      expect(tool("meet_rooms_list").annotations?.readOnlyHint).toEqual(true);

      const made = await server.tool("omz_k_ada", "meet_rooms_create", { body: { title: "Design review" } });
      const id: string = made.id;
      const slug: string = made.slug;
      expect(slug.startsWith("design-review-"), slug).toBe(true);
      const read = await server.tool("omz_k_bob", "meet_rooms_get", { id });
      expect(read.created_by).toEqual(ADA);
      const changed = await server.tool("omz_k_ada", "meet_rooms_update", {
        id,
        body: { starts_at: "2030-01-01T09:00:00Z" },
      });
      expect(changed.status).toEqual("scheduled");
      const refused = await server.mcp("omz_k_bob", "tools/call", {
        name: "meet_rooms_update",
        arguments: { id, body: { title: "Mine" } },
      });
      expect(refused?.result?.isError, JSON.stringify(refused)).toEqual(true);

      const link = await server.tool("omz_k_bob", "meet_join", { id });
      const claims = await server.claims(link);
      expect(claims.room).toEqual(slug);
      expect(claims.context.user.id).toEqual(BOB);
      expect(claims.context.user.moderator).toBe(false);
    } finally {
      await server.stop();
    }
  },
  TIMEOUT_MS,
);
