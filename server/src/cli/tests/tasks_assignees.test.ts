// Several assignees over `omzero tasks ...` and `omzero mcp`. The commands and tools come from the server's OpenAPI,
// so `assignee_ids`, `assignee-add` and `assignee-remove` reach agents with no CLI or MCP code of their own.
// The server runs on a database of its own beside a stand-in engine with Kaneo's shapes
// (`modules/tasks/fake-engine.ts`); it skips without `OMZ_TEST_DATABASE_URL`.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, test } from "bun:test";

import {
  Actor,
  type AppState,
  type Authenticator,
  Config,
  module,
  OmzError,
  Secret,
  settings,
} from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { spec as mcpSpec } from "../../modules/mcp/index.ts";
import { spec as mentionsSpec } from "../../modules/mentions/index.ts";
import { spec as notifySpec } from "../../modules/notify/index.ts";
import { spec as peopleSpec } from "../../modules/people/index.ts";
import { spec as servicesSpec } from "../../modules/services/index.ts";
import { FakeKaneo } from "../../modules/tasks/fake-engine.ts";
import { URL_SETTING as HOOK_URL_SETTING } from "../../modules/tasks/hooks.ts";
import { adopt, spec as tasksSpec } from "../../modules/tasks/index.ts";
import { router } from "../../server/index.ts";
import { Command, handlerOf, Listener, lossy, type Value } from "./support-modules/harness.ts";

const ADA = "0193f1a2-0000-7000-8000-00000000000a";
const BOB = "0193f1a2-0000-7000-8000-00000000000b";
const CY = "0193f1a2-0000-7000-8000-00000000000c";
const SCOPES = ["people:read", "notify:read", "tasks:read", "tasks:write"];
const PEOPLE: [string, string, string][] = [
  [ADA, "ada@example.com", "Ada Example"],
  [BOB, "bob@example.com", "Bob Example"],
  [CY, "cy@example.com", "Cy Example"],
];

/** Each person's API key is `key-<person id>`. */
const authenticate: Authenticator = (_state: AppState, headers: Headers): Promise<Actor> => {
  const value = headers.get("authorization");
  const owner = PEOPLE.find(([id]) => value === `Bearer key-${id}`)?.[0];
  if (owner === undefined) return Promise.reject(OmzError.unauthorized());
  return Promise.resolve(Actor.apiKey({ key_id: owner, owner, scopes: SCOPES }));
};

interface Live {
  url: string;
  home: string;
}

/** `omzero --json <args>` as `person`; its JSON, or the failure with its stderr. */
async function cli(live: Live, person: string, args: readonly string[]): Promise<Value> {
  const output = await command(live, person, ["--json", ...args]).output();
  expect(output.success, `${args.join(" ")}: ${lossy(output.stderr)}`).toBe(true);
  return JSON.parse(lossy(output.stdout));
}

function command(live: Live, person: string, args: readonly string[]): Command {
  return new Command()
    .args(args)
    .env("HOME", live.home)
    .env("XDG_CONFIG_HOME", join(live.home, "config"))
    .env("XDG_CACHE_HOME", join(live.home, "cache"))
    .env("OMZ_URL", live.url)
    .env("OMZ_API_KEY", `key-${person}`)
    .envRemove("OMZ_PROFILE")
    .envRemove("OMZ_FINGERPRINT")
    .envRemove("OMZ_CONFIG");
}

/** One `omzero mcp` session as `person`: `tools/list`, then each tool call; the list and each call's result. */
async function mcp(live: Live, person: string, calls: readonly (readonly [string, Value])[]): Promise<Value[]> {
  const lines: Value[] = [
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "tasks-assignees", version: "1" } },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
  ];
  calls.forEach(([name, args], index) => {
    lines.push({ jsonrpc: "2.0", id: index + 2, method: "tools/call", params: { name, arguments: args } });
  });
  const output = await command(live, person, ["mcp"]).output(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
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

// The server, its database and the engine are set up once, outside the test. CREATE and DROP DATABASE wait
// on a cluster-wide checkpoint, which costs seconds when other test processes write.
let temp: TempDb | null = null;
let engine: FakeKaneo | null = null;
let listener: Listener | null = null;
let state: AppState | null = null;
let live: Live | null = null;
const home = mkdtempSync(join(tmpdir(), "omz-tasks-assignees-"));

beforeAll(async () => {
  temp = await TempDb.create();
  if (temp === null) return;
  engine = new FakeKaneo();
  listener = Listener.bind("127.0.0.1", 0);
  const config = Config.default();
  state = testState([peopleSpec(), notifySpec(), tasksSpec(), mcpSpec(), servicesSpec(), mentionsSpec()], {
    config,
    authenticator: authenticate,
  });
  await state.attachDb(await temp.connect());
  const pool = state.db().sql;
  for (const [id, email, name] of PEOPLE) {
    await pool.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [id, email, name]);
  }
  for (const id of ["people", "notify", "tasks", "mcp", "mentions"]) await module.setState(state, id, "enabled");
  await settings.set(pool, HOOK_URL_SETTING, `http://127.0.0.1:${listener.port()}/api/v1/tasks/hooks/kaneo`);
  await adopt(state, {
    url: engine.start(),
    origin: "https://tasks.example.com",
    system_password: new Secret("a-system-password"),
    database_url: null,
  });
  state.setMode("ready");
  listener.serve(handlerOf(await router(state)));
  live = { url: `http://127.0.0.1:${listener.port()}`, home };
});

afterAll(async () => {
  await engine?.stop();
  await listener?.stop();
  await state?.dbIfAttached()?.close();
  await temp?.drop();
  rmSync(home, { recursive: true, force: true });
});

test("several assignees over the CLI and MCP", async () => {
  if (live === null) return;
  // The commands: create with several, add one, remove one, then the old single-field write.
  const workspaces = await cli(live, ADA, ["tasks", "workspaces"]);
  const workspace: string = workspaces.items[0].id;
  const project = await cli(live, ADA, [
    "tasks",
    "project-create",
    "--data",
    JSON.stringify({ workspace_id: workspace, name: "Launch", key: "LAU" }),
  ]);
  const made = await cli(live, ADA, [
    "tasks",
    "create",
    project.id,
    "--data",
    JSON.stringify({ title: "Write the plan", assignee_ids: [BOB, CY] }),
  ]);
  expect([made.ref, made.assignee_id, made.assignee_ids]).toEqual(["LAU-1", BOB, [BOB, CY]]);
  const added = await cli(live, ADA, ["tasks", "assignee-add", "LAU-1", ADA]);
  expect(added.assignee_ids).toEqual([BOB, CY, ADA]);
  const removed = await cli(live, ADA, ["tasks", "assignee-remove", "LAU-1", BOB]);
  expect([removed.assignee_id, removed.assignee_ids]).toEqual([CY, [CY, ADA]]);
  // `tasks mine` and the list's assignee filter find the task for anyone on it, not only the first. The three reads
  // change nothing, so their processes run side by side.
  const [mine, listed, bobMine] = await Promise.all([
    cli(live, ADA, ["tasks", "mine"]),
    cli(live, ADA, ["tasks", "list", project.id, "--assignee_id", ADA]),
    cli(live, BOB, ["tasks", "mine"]),
  ]);
  expect(mine.items.map((task: Value) => task.ref)).toEqual(["LAU-1"]);
  expect(listed.items.map((task: Value) => [task.ref, task.assignee_ids])).toEqual([["LAU-1", [CY, ADA]]]);
  expect(bobMine.items).toEqual([]);
  const single = await cli(live, ADA, ["tasks", "update", "LAU-1", "--data", JSON.stringify({ assignee_id: BOB })]);
  expect([single.assignee_id, single.assignee_ids]).toEqual([BOB, [BOB]]);

  // The tools: the schemas carry the list, and the same writes work.
  const [listing, update, add, remove, mineNow] = await mcp(live, BOB, [
    ["tasks_update", { task: "LAU-1", body: { assignee_ids: [BOB, CY, ADA] } }],
    ["tasks_assignee_add", { task: "LAU-1", person: CY }],
    ["tasks_assignee_remove", { task: "LAU-1", person: ADA }],
    ["tasks_mine", {}],
  ]);
  const tools = new Map<string, Value>(listing.tools.map((tool: Value) => [tool.name, tool]));
  expect(tools.has("tasks_assignee_add") && tools.has("tasks_assignee_remove")).toBe(true);
  for (const name of ["tasks_create", "tasks_update"]) {
    const body = tools.get(name).inputSchema.properties.body;
    expect(JSON.stringify(body), name).toContain("assignee_ids");
  }
  expect(tools.get("tasks_assignee_remove").inputSchema.required.toSorted()).toEqual(["person", "task"]);
  expect(structured(update).assignee_ids).toEqual([BOB, CY, ADA]);
  expect(structured(add).assignee_ids).toEqual([BOB, CY, ADA]);
  expect(structured(remove).assignee_ids).toEqual([BOB, CY]);
  expect(structured(mineNow).items.map((task: Value) => task.ref)).toEqual(["LAU-1"]);
  const cyMine = await cli(live, CY, ["tasks", "mine"]);
  expect(cyMine.items.map((task: Value) => task.assignee_ids)).toEqual([[BOB, CY]]);
});
