// The Audit module over `omzero audit list` and `omzero mcp`.
// The command and the tool come from the module's OpenAPI, with no CLI or MCP code of its own.
// The server runs on a database of its own; the test skips without `OMZ_TEST_DATABASE_URL`.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, test } from "bun:test";

import { Actor, type AppState, type Authenticator, Config, module, OmzError } from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { Command, handlerOf, Listener, lossy, type Value } from "../../cli/tests/support-modules/harness.ts";
import { router } from "../../server/index.ts";
import { spec as mcpSpec } from "../mcp/index.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { spec as auditSpec } from "./index.ts";

const ADA = "0193f1a2-0000-7000-8000-00000000000a";
const SCOPES = ["people:read", "audit:read"];

const authenticate: Authenticator = (_state: AppState, headers: Headers): Promise<Actor> => {
  if (headers.get("authorization") !== `Bearer key-${ADA}`) return Promise.reject(OmzError.unauthorized());
  return Promise.resolve(Actor.apiKey({ key_id: ADA, owner: ADA, scopes: SCOPES }));
};

interface Live {
  url: string;
  home: string;
}

function command(live: Live, args: readonly string[]): Command {
  return new Command()
    .args(args)
    .env("HOME", live.home)
    .env("XDG_CONFIG_HOME", join(live.home, "config"))
    .env("XDG_CACHE_HOME", join(live.home, "cache"))
    .env("OMZ_URL", live.url)
    .env("OMZ_API_KEY", `key-${ADA}`)
    .envRemove("OMZ_PROFILE")
    .envRemove("OMZ_FINGERPRINT")
    .envRemove("OMZ_CONFIG");
}

/** `omzero <args>`: its stdout, or a failure with its stderr. */
async function text(live: Live, args: readonly string[]): Promise<string> {
  const output = await command(live, args).output();
  expect(output.success, `${args.join(" ")}: ${lossy(output.stderr)}`).toBe(true);
  return lossy(output.stdout);
}

async function cli(live: Live, args: readonly string[]): Promise<Value> {
  return JSON.parse(await text(live, ["--json", ...args]));
}

/** One `omzero mcp` session: `tools/list`, then each tool call; the list and each call's result. */
async function mcp(live: Live, calls: readonly (readonly [string, Value])[]): Promise<Value[]> {
  const lines: Value[] = [
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "audit-surfaces", version: "1" } },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
  ];
  calls.forEach(([name, args], index) => {
    lines.push({ jsonrpc: "2.0", id: index + 2, method: "tools/call", params: { name, arguments: args } });
  });
  const output = await command(live, ["mcp"]).output(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  const replies: Value[] = lossy(output.stdout)
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line));
  const out: Value[] = [];
  for (let id = 1; id <= calls.length + 1; id += 1) {
    const reply = replies.find((one) => one?.id === id);
    if (reply === undefined) throw new Error(`no reply ${id}: ${lossy(output.stderr)}`);
    out.push(reply.result ?? reply.error);
  }
  return out;
}

function structured(result: Value): Value {
  expect(result?.isError, JSON.stringify(result)).toBe(false);
  return result.structuredContent;
}

// The server and its database are set up once, outside the test: CREATE and DROP DATABASE wait on a cluster-wide
// checkpoint, which costs seconds when other test processes write.
let temp: TempDb | null = null;
let listener: Listener | null = null;
let state: AppState | null = null;
let live: Live | null = null;
const home = mkdtempSync(join(tmpdir(), "omz-audit-home-"));

beforeAll(async () => {
  temp = await TempDb.create();
  if (temp === null) return;
  listener = Listener.bind("127.0.0.1", 0);
  state = testState([peopleSpec(), auditSpec(), mcpSpec()], { config: Config.default(), authenticator: authenticate });
  await state.attachDb(await temp.connect());
  const pool = state.db().sql;
  await pool.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [ADA, "ada@example.com", "Ada Example"]);
  await pool.unsafe(
    "INSERT INTO omz.audit_log (id, actor_kind, actor_id, action, target) VALUES ($1, 'user', $2, 'people.create', 'person:1'), ($3, 'user', $2, 'tasks.create', 'task:1')",
    ["0193f1a2-0000-7000-8000-0000000000a1", ADA, "0193f1a2-0000-7000-8000-0000000000a2"],
  );
  for (const id of ["people", "audit", "mcp"]) await module.setState(state, id, "enabled");
  state.setMode("ready");
  listener.serve(handlerOf(await router(state)));
  live = { url: `http://127.0.0.1:${listener.port()}`, home };
});

afterAll(async () => {
  await listener?.stop();
  await state?.dbIfAttached()?.close();
  await temp?.drop();
  rmSync(home, { recursive: true, force: true });
});

test("audit.list is the MCP tool audit_list and the command omzero audit list", async () => {
  if (live === null) return;
  const help = await text(live, ["audit", "--help"]);
  expect(help).toContain("list");

  const [listing, listed] = await mcp(live, [["audit_list", { module: "people" }]]);
  const tool = listing.tools.find((one: Value) => one.name === "audit_list");
  expect(Object.keys(tool.inputSchema.properties).toSorted()).toEqual(["action", "actor", "cursor", "from", "limit", "module", "to"]);
  expect(String(tool.description ?? "").length).toBeGreaterThan(10);
  expect(structured(listed).items.map((item: Value) => item.action)).toEqual(["people.create"]);

  const page = await cli(live, ["audit", "list"]);
  expect(page.items.map((item: Value) => item.action)).toEqual(["tasks.create", "people.create"]);
  expect(page.next_cursor).toBeNull();
});
