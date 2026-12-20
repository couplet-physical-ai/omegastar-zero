// The Google-only sign-in lock leaves API-key callers alone and refuses anonymous calls with a bare 401.
// With the lock on, the generated `omzero` commands
// and the MCP tools answer a key exactly as before. Skips when `OMZ_TEST_DATABASE_URL` is unset.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, test } from "bun:test";

import { Actor, AppState, Config, module, OmzError, settings, type Authenticator } from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import { forgetLock, readLock, writeLock } from "../../modules/identity/lock.ts";
import { spec as mcpSpec } from "../../modules/mcp/index.ts";
import { spec as identitySpec } from "../../modules/identity/index.ts";
import { spec as meetSpec } from "../../modules/meet/index.ts";
import { router } from "../../server/index.ts";
import { Command, debugArgs, handlerOf, Listener, lossy, uuidFromU128, type Value } from "./support-modules/harness.ts";

const ADA = uuidFromU128(0xadan);

/// Booting the shared server (a new database and its migrations) may take a while on a loaded machine.
const BOOT_MS = 120_000;

/// `omz_k_admin` is Ada's API key for meetings and access admin; any other key is refused and no key is anonymous.
const authenticate: Authenticator = (_state: AppState, headers: Headers): Promise<Actor> => {
  const value = headers.get("authorization");
  if (value === "Bearer omz_k_admin") {
    return Promise.resolve(Actor.apiKey({ key_id: ADA, owner: ADA, scopes: ["meet:read", "meet:write", "access:admin"] }));
  }
  if (value !== null) return Promise.reject(OmzError.unauthorized());
  return Promise.resolve(Actor.anonymous());
};

class Server {
  private constructor(
    readonly url: string,
    readonly state: AppState,
    private readonly data: string,
    private readonly db: TempDb,
    private readonly listener: Listener,
  ) {}

  /// Access, meetings and MCP on a new database, with the lock turned on for `example.org`.
  static async start(): Promise<Server | undefined> {
    const db = await TempDb.create();
    if (db === null) {
      return undefined;
    }
    const data = mkdtempSync(join(tmpdir(), "omz-lock-data-"));
    let listener: Listener | undefined;
    try {
      const config = Config.default();
      config.dataDir = data;
      const state = AppState.new(config, [identitySpec(), meetSpec(), mcpSpec()], authenticate);
      await state.attachDb(await db.connect());
      await module.setState(state, "meet", "enabled");
      const pool = state.db().pool();
      await settings.set(pool, "meet.state", { domain: "work.example.com" });
      await writeLock(pool, { enabled: true, domains: ["@Example.org"] });
      listener = Listener.bind("127.0.0.1", 0);
      const url = `http://${listener.localAddr()}`;
      listener.serve(handlerOf(await router(state)));
      return new Server(url, state, data, db, listener);
    } catch (error) {
      // A start that fails halfway leaves no database behind.
      await listener?.stop();
      await db.drop();
      rmSync(data, { recursive: true, force: true });
      throw error;
    }
  }

  async stop(): Promise<void> {
    forgetLock();
    await this.listener.stop();
    await this.db.drop();
    rmSync(this.data, { recursive: true, force: true });
  }

  /// `omzero --json <args>` with the admin key; its parsed output, or null when it printed nothing.
  async omzero(home: string, args: string[]): Promise<Value> {
    const command = new Command()
      .arg("--json")
      .args(args)
      .env("HOME", home)
      .env("XDG_CONFIG_HOME", join(home, "config"))
      .env("XDG_CACHE_HOME", join(home, "cache"))
      .env("OMZ_URL", this.url)
      .env("OMZ_API_KEY", "omz_k_admin")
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

  /// `omzero <args>` with the admin key and no `--json`; its stdout and stderr together.
  async omzeroText(home: string, args: string[]): Promise<string> {
    const command = new Command()
      .args(args)
      .env("HOME", home)
      .env("XDG_CONFIG_HOME", join(home, "config"))
      .env("XDG_CACHE_HOME", join(home, "cache"))
      .env("OMZ_URL", this.url)
      .env("OMZ_API_KEY", "omz_k_admin")
      .envRemove("OMZ_PROFILE")
      .envRemove("OMZ_FINGERPRINT");
    const output = await command.output();
    return `${lossy(output.stdout)}\n${lossy(output.stderr)}`;
  }

  /// One MCP request with the admin key; the JSON-RPC reply.
  async mcp(method: string, params: Value): Promise<Value> {
    const body = { jsonrpc: "2.0", id: 1, method, params };
    const answer = await fetch(`${this.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer omz_k_admin",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify(body),
    });
    expect(answer.status).toBe(200);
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
}

/// One server, database and CLI home for every test of this file; undefined when no test database is set.
let server: Server | undefined;
let home = "";

beforeAll(async () => {
  server = await Server.start();
  home = mkdtempSync(join(tmpdir(), "omz-lock-"));
}, BOOT_MS);

afterAll(async () => {
  rmSync(home, { recursive: true, force: true });
  await server?.stop();
}, BOOT_MS);

test("the_lock_is_stored_on_with_normal_domains", async () => {
  if (server === undefined) return;
  forgetLock();
  expect(await readLock(server.state)).toEqual({ enabled: true, domains: ["example.org"] });
});

test("an_api_key_profile_still_runs_commands_while_the_lock_is_on", async () => {
  if (server === undefined) return;
  const room = `{"title":"Weekly ops","slug":"weekly-ops"}`;
  const made = await server.omzero(home, ["meet", "rooms-create", "--data", room]);
  expect(made?.created_by, JSON.stringify(made)).toBe(ADA);
  const listed = await server.omzero(home, ["meet", "rooms-list"]);
  expect(JSON.stringify(listed)).toContain("weekly-ops");
});

test("mcp_tools_still_answer_a_key_while_the_lock_is_on", async () => {
  if (server === undefined) return;
  const listed = await server.mcp("tools/list", {});
  const tools: Value[] = listed?.result?.tools;
  expect(Array.isArray(tools), JSON.stringify(listed)).toBe(true);
  const names = tools.map((tool) => tool.name);
  expect(names).toContain("meet_rooms_create");
  expect(names).toContain("meet_rooms_list");
  const body = { title: "Design review" };
  const made = await server.mcp("tools/call", { name: "meet_rooms_create", arguments: { body } });
  expect(made?.result?.isError, JSON.stringify(made)).toBe(false);
  const reply = await server.mcp("tools/call", { name: "meet_rooms_list", arguments: {} });
  expect(reply?.result?.isError, JSON.stringify(reply)).toBe(false);
  expect(JSON.stringify(reply.result.structuredContent)).toContain(made.result.structuredContent.id);
});

/// No product name may leak from a refused call.
const PRODUCT = /omegastar|omzero|omega\s*star|omz/i;

test("anonymous_calls_get_a_bare_401_while_the_lock_is_on", async () => {
  if (server === undefined) return;
  const calls: [string, RequestInit][] = [
    ["/api/v1/meet/rooms", { method: "GET" }],
    ["/api/v1/access/google-lock", { method: "GET" }],
    [
      "/mcp",
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      },
    ],
  ];
  for (const [path, init] of calls) {
    const answer = await fetch(`${server.url}${path}`, init);
    expect(answer.status, path).toBe(401);
    expect(await answer.text(), path).toBe("");
    for (const [name, value] of answer.headers) {
      expect(PRODUCT.test(value), `${path} ${name}: ${value}`).toBe(false);
    }
  }
});

test("the_cli_lists_the_three_lock_commands", async () => {
  if (server === undefined) return;
  const text = await server.omzeroText(home, ["access", "--help"]);
  expect(text).toContain("access google lock get");
  expect(text).toContain("access google lock set");
  expect(text).toContain("access google lock test");
  const read = await server.omzero(home, ["access", "google-lock-get"]);
  expect(read?.enabled, JSON.stringify(read)).toBe(true);
});

test("mcp_lists_the_three_lock_tools", async () => {
  if (server === undefined) return;
  const listed = await server.mcp("tools/list", {});
  const tools: Value[] = listed?.result?.tools;
  expect(Array.isArray(tools), JSON.stringify(listed)).toBe(true);
  const names = tools.map((tool) => tool.name);
  expect(names).toContain("access_google_lock_get");
  expect(names).toContain("access_google_lock_set");
  expect(names).toContain("access_google_lock_test");
});
