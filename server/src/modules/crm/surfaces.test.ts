// The CRM module over `omzero crm ...` and `omzero mcp`. Commands and tools come from the module's OpenAPI, so
// every contract operation id must reach agents with no CLI or MCP code of its own. The server runs with an in-memory
// engine behind the provider seam and no database: the routes under test write only audit entries,
// which a stand-in keeps.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";

import { Actor, type AppState, audit, type Authenticator, Config, newId, OmzError } from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import { Command, handlerOf, Listener, lossy, type Value } from "../../cli/tests/support-modules/harness.ts";
import { router } from "../../server/index.ts";
import { spec as mcpSpec } from "../mcp/index.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { spec as crmSpec } from "./index.ts";
import { setCrmProvider } from "./provider.ts";
import { FakeCrmEngine } from "./fake-engine.ts";

const ADA = "0193f1a2-0000-7000-8000-00000000000a";
const SCOPES = ["people:read", "crm:read", "crm:write", "crm:admin"];

/** Every operation id of the contract; each is a tool (`.` as `_`) and a command (`.` and `_` as a space). */
const OPERATIONS = [
  "crm.status",
  "crm.admin_install",
  "crm.admin_purge",
  "crm.admin_remove",
  ...["companies", "people", "deals", "notes"].flatMap((kind) => ["list", "create", "get", "update", "delete"].map((verb) => `crm.${kind}.${verb}`)),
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
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "crm-surfaces", version: "1" } },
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

let live: Live | null = null;
const listener = Listener.bind("127.0.0.1", 0);
const home = mkdtempSync(join(tmpdir(), "omz-crm-home-"));
const engine = new FakeCrmEngine();
const state = testState([peopleSpec(), crmSpec(), mcpSpec()], { config: Config.default(), authenticator: authenticate });

// No database: a fresh one costs a CREATE and a DROP DATABASE.
// Each is a cluster checkpoint that can outlast the hook timeout on a busy server.
// The database is not what this test tests.
// Any SQL but the audit entries and the lookup of an owner (Ada, an active person) fails it.
const audited: string[] = [];
const spies: { mockRestore(): void }[] = [];

const refuse = (sql: unknown): Promise<never> => Promise.reject(new Error(`unexpected SQL: ${String(sql)}`));
const people = (sql: unknown, params: unknown[]): Promise<{ active: boolean }[]> =>
  sql === "SELECT active FROM omz.people WHERE id = $1" ? Promise.resolve(params[0] === ADA ? [{ active: true }] : []) : refuse(sql);

beforeAll(async () => {
  setCrmProvider({ state: () => Promise.resolve("ready"), engine: () => Promise.resolve(engine) });
  const tx = { unsafe: refuse };
  spies.push(
    spyOn(state, "db").mockReturnValue({ sql: { unsafe: people, begin: (body: (conn: unknown) => Promise<unknown>) => body(tx) } } as never),
    spyOn(audit, "record").mockImplementation(((conn: unknown, _actor: Actor, action: string) => {
      expect(conn).toBe(tx);
      audited.push(action);
      return Promise.resolve(newId());
    }) as never),
  );
  for (const id of ["people", "crm", "mcp"]) state.module(id)?.setStateInMemory("enabled");
  state.setMode("ready");
  listener.serve(handlerOf(await router(state)));
  live = { url: `http://127.0.0.1:${listener.port()}`, home };
});

afterAll(async () => {
  setCrmProvider({ state: () => Promise.resolve("off"), engine: () => Promise.resolve(null) });
  await listener.stop();
  for (const spy of spies) spy.mockRestore();
  rmSync(home, { recursive: true, force: true });
});

test("the module registry lists CRM, and the help lists every command", async () => {
  if (live === null) throw new Error("the server did not start");
  const listed = (await (await fetch(`${live.url}/api/modules`, { headers: { authorization: `Bearer key-${ADA}` } })).json()) as Value;
  const row = (Array.isArray(listed) ? listed : listed.items).find((one: Value) => one.id === "crm");
  expect([row?.id, row?.name, row?.enabled]).toEqual(["crm", "CRM", true]);
  const help = await text(live, ["crm", "--help"]);
  for (const id of OPERATIONS) expect(help, id).toContain(id.replace(/[._]/g, " "));
});

test("every contract operation is an MCP tool, with its parameters, and records round trip over MCP", async () => {
  if (live === null) throw new Error("the server did not start");
  const [listing, made, listed, status] = await mcp(live, [
    ["crm_companies_create", { body: { name: "Example Corp", domain: "example.com" } }],
    ["crm_companies_list", { q: "example" }],
    ["crm_status", {}],
  ]);
  const tools = new Map<string, Value>(listing.tools.map((tool: Value) => [tool.name, tool]));
  for (const id of OPERATIONS) expect(tools.has(id.replaceAll(".", "_")), id).toBe(true);
  expect(tools.get("crm_companies_create").inputSchema.properties.body).toBeDefined();
  expect(tools.get("crm_deals_get").inputSchema.required).toContain("id");
  expect(Object.keys(tools.get("crm_deals_list").inputSchema.properties)).toEqual(expect.arrayContaining(["q", "stage", "limit", "cursor"]));
  expect(Object.keys(tools.get("crm_notes_list").inputSchema.properties)).toEqual(expect.arrayContaining(["company_id", "person_id", "deal_id"]));
  for (const [name, tool] of tools) {
    if (name.startsWith("crm_")) expect(String(tool.description ?? "").length, name).toBeGreaterThan(10);
  }
  const company = structured(made);
  expect([company.name, company.domain]).toEqual(["Example Corp", "example.com"]);
  expect(structured(listed).items.map((item: Value) => item.id)).toEqual([company.id]);
  expect(structured(status)).toEqual({ state: "ready" });
});

test("omzero crm deals create and get", async () => {
  if (live === null) throw new Error("the server did not start");
  const deal = await cli(live, ["crm", "deals", "create", "--data", JSON.stringify({ name: "Renewal", amount: 1200.5 })]);
  expect([deal.name, deal.stage, deal.amount, deal.currency]).toEqual(["Renewal", "new", 1200.5, "USD"]);
  expect((await cli(live, ["crm", "deals", "get", deal.id])).id).toBe(deal.id);
});

test("omzero crm deals update, list and delete", async () => {
  if (live === null) throw new Error("the server did not start");
  const deal = (await engine.create("deals", { name: "Pilot" })) as Value;
  const moved = await cli(live, ["crm", "deals", "update", deal.id, "--data", JSON.stringify({ stage: "proposal" })]);
  expect(moved.stage).toBe("proposal");
  const page = await cli(live, ["crm", "deals", "list", "--stage", "proposal"]);
  expect(page.items.map((item: Value) => item.id)).toEqual([deal.id]);
  await text(live, ["crm", "deals", "delete", deal.id]);
  expect(await engine.get("deals", deal.id)).toBeNull();
  expect(audited).toEqual(expect.arrayContaining(["crm.companies.create", "crm.deals.create", "crm.deals.update", "crm.deals.delete"]));
});

test("crm_admin_purge and omzero crm admin purge take the confirm word and refuse any other before touching anything", async () => {
  if (live === null) throw new Error("the server did not start");
  const [listing, refused] = await mcp(live, [["crm_admin_purge", { body: { confirm: "nope" } }]]);
  const tool = (listing.tools as Value[]).find((one) => one.name === "crm_admin_purge");
  expect(tool?.inputSchema.required).toContain("body");
  expect(tool?.inputSchema.properties.body.required).toEqual(["confirm"]);
  expect(tool?.annotations?.destructiveHint).toBe(true);
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused)).toContain("crm_confirm");
  const output = await command(live, ["crm", "admin", "purge", "--data", JSON.stringify({ confirm: "nope" })]).output();
  expect(output.success).toBe(false);
  expect(lossy(output.stderr)).toContain("crm_confirm");
  expect(audited).not.toContain("crm.admin_purge");
});

test("owners reach agents: owner_id is in the tools' inputs and list filters, and an owner round trips over MCP and the CLI", async () => {
  if (live === null) throw new Error("the server did not start");
  const [listing, made, refused] = await mcp(live, [
    ["crm_deals_create", { body: { name: "Owned pilot", owner_id: ADA } }],
    ["crm_companies_create", { body: { name: "Example Corp", owner_id: "0193f1a2-0000-7000-8000-0000000000ff" } }],
  ]);
  const tools = new Map<string, Value>(listing.tools.map((tool: Value) => [tool.name, tool]));
  for (const kind of ["companies", "deals"]) {
    expect(Object.keys(tools.get(`crm_${kind}_list`).inputSchema.properties), kind).toContain("owner_id");
    for (const verb of ["create", "update"]) {
      expect(JSON.stringify(tools.get(`crm_${kind}_${verb}`).inputSchema.properties.body), `${kind} ${verb}`).toContain("owner_id");
    }
  }
  for (const kind of ["people", "notes"]) expect(Object.keys(tools.get(`crm_${kind}_list`).inputSchema.properties), kind).not.toContain("owner_id");
  const deal = structured(made);
  expect([deal.name, deal.owner_id]).toEqual(["Owned pilot", ADA]);
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused.structuredContent ?? refused.content)).toContain("invalid_field");

  const page = await cli(live, ["crm", "deals", "list", "--owner-id", ADA]);
  expect(page.items.map((item: Value) => item.id)).toEqual([deal.id]);
  const cleared = await cli(live, ["crm", "deals", "update", deal.id, "--data", JSON.stringify({ owner_id: null })]);
  expect(cleared.owner_id).toBeNull();
  expect((await cli(live, ["crm", "deals", "list", "--owner-id", ADA])).items).toEqual([]);
  const company = await cli(live, ["crm", "companies", "create", "--data", JSON.stringify({ name: "Sample Inc", owner_id: ADA })]);
  expect(company.owner_id).toBe(ADA);
  expect((await cli(live, ["crm", "companies", "list", "--owner-id", ADA])).items.map((item: Value) => item.id)).toEqual([company.id]);
});
