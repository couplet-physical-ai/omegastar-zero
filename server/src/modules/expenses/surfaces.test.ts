// The Expenses module over `omzero expenses ...` and `omzero mcp`. Commands and tools come from the module's
// OpenAPI, so every contract operation id must reach agents with no CLI or MCP code of its own. The server runs
// on a database of its own; the test skips without `OMZ_TEST_DATABASE_URL`.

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
import { spec as expensesSpec } from "./index.ts";

const ADA = "0193f1a2-0000-7000-8000-00000000000a";
const SCOPES = ["people:read", "expenses:read", "expenses:write", "expenses:admin"];

/** Every operation id of the contract; each is a tool (`.` as `_`) and a command (`.` as a space). */
const OPERATIONS = [
  "expenses.list",
  "expenses.create",
  "expenses.get",
  "expenses.update",
  "expenses.delete",
  "expenses.receipts.add",
  "expenses.receipts.download",
  "expenses.receipts.delete",
  "expenses.reimburse",
  "expenses.unreimburse",
  "expenses.policy.get",
  "expenses.policy.set",
  "expenses.receipts.read",
  "expenses.receipts.read_stored",
  "expenses.export",
  "expenses.import_template",
  "expenses.import",
  "expenses.reading.get",
  "expenses.reading.set",
  "expenses.reading.test",
  "expenses.reading.models",
];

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
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "expenses-surfaces", version: "1" } },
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
const home = mkdtempSync(join(tmpdir(), "omz-expenses-home-"));

beforeAll(async () => {
  temp = await TempDb.create();
  if (temp === null) return;
  listener = Listener.bind("127.0.0.1", 0);
  state = testState([peopleSpec(), expensesSpec(), mcpSpec()], { config: Config.default(), authenticator: authenticate });
  await state.attachDb(await temp.connect());
  const pool = state.db().sql;
  await pool.unsafe("INSERT INTO omz.people (id, email, name) VALUES ($1, $2, $3)", [ADA, "ada@example.com", "Ada Example"]);
  for (const id of ["people", "expenses", "mcp"]) await module.setState(state, id, "enabled");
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

test("every contract operation is an MCP tool and a command; create and list round trip over both", async () => {
  if (live === null) return;
  // The help lists every command.
  const help = await text(live, ["expenses", "--help"]);
  for (const id of OPERATIONS) expect(help, id).toContain(id.replace(/[._]/g, " "));

  // Tools: every operation, with the path parameter and body the contract gives it.
  const [listing, made, listed] = await mcp(live, [
    ["expenses_create", { body: { amount: "12.34", currency: "USD", merchant: "Example Corp", spent_on: "2026-12-01" } }],
    ["expenses_list", {}],
  ]);
  const tools = new Map<string, Value>(listing.tools.map((tool: Value) => [tool.name, tool]));
  for (const id of OPERATIONS) expect(tools.has(id.replaceAll(".", "_")), id).toBe(true);
  expect(tools.get("expenses_create").inputSchema.properties.body).toBeDefined();
  expect(tools.get("expenses_get").inputSchema.required).toContain("id");
  expect(tools.get("expenses_receipts_add").inputSchema.required).toContain("id");
  for (const [name, tool] of tools) {
    if (name.startsWith("expenses_")) expect(String(tool.description ?? "").length, name).toBeGreaterThan(10);
  }
  const viaMcp = structured(made);
  expect([viaMcp.amount, viaMcp.currency, viaMcp.merchant, viaMcp.person_id]).toEqual(["12.34", "USD", "Example Corp", ADA]);
  expect(structured(listed).items.map((item: Value) => item.id)).toEqual([viaMcp.id]);

  // Commands: create, then list and get.
  const viaCli = await cli(live, [
    "expenses",
    "create",
    "--data",
    JSON.stringify({ amount: 7.5, currency: "USD", merchant: "Sample Cafe", spent_on: "2026-12-02" }),
  ]);
  expect([viaCli.amount, viaCli.merchant, viaCli.status]).toEqual(["7.50", "Sample Cafe", "to_reimburse"]);
  // The two reads change nothing, so their processes run side by side.
  const [page, got] = await Promise.all([cli(live, ["expenses", "list"]), cli(live, ["expenses", "get", viaCli.id])]);
  expect(page.items.map((item: Value) => item.id).toSorted()).toEqual([viaMcp.id, viaCli.id].toSorted());
  expect(page.totals).toEqual([{ currency: "USD", amount: "19.84", count: 2 }]);
  expect(got.id).toBe(viaCli.id);
});
