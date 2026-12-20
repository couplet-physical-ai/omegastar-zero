// A delete is gone at once on every surface: REST, `omzero crm ...` and MCP tools, through the real Twenty engine
// client. The engine is a stand-in for Twenty's REST that lags after a delete, as an engine in trouble may.
// The deleted row stays in lists. A get of it fails as Twenty fails: a 400 for an error of its own, logged nowhere.
// No database: the routes write only audit entries, which a stand-in keeps.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";

import { Actor, type AppState, audit, type Authenticator, Config, HttpClient, newId, OmzError } from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import { Command, handlerOf, Listener, lossy, type Value } from "../../cli/tests/support-modules/harness.ts";
import { router } from "../../server/index.ts";
import { spec as mcpSpec } from "../mcp/index.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { TwentyEngine } from "./engine.ts";
import { spec as crmSpec } from "./index.ts";
import { setCrmProvider } from "./provider.ts";

const ADA = "0193f1a2-0000-7000-8000-00000000000b";
const SCOPES = ["people:read", "crm:read", "crm:write"];
type Json = Record<string, unknown>;

// The stand-in: companies and note targets, Twenty 2.74's answer shapes, and a read that lags every delete.
const companies = new Map<string, Json>();
const deleted = new Map<string, Json>();
let made = 0;

function twenty(request: Request): Promise<Response> {
  return (async () => {
    const url = new URL(request.url);
    const [, plural, id] = url.pathname.split("/").filter((part) => part !== "");
    if (plural === "noteTargets") return Response.json({ data: { noteTargets: [] }, pageInfo: { hasNextPage: false, endCursor: null } });
    if (plural !== "companies") return Response.json({ statusCode: 404, messages: ["no such object"] }, { status: 404 });
    if (id === undefined && request.method === "POST") {
      made += 1;
      const body = (await request.json()) as Json;
      const row = { id: `00000000-0000-4000-8000-${made.toString(16).padStart(12, "0")}`, createdAt: "2026-12-20T06:00:00.000Z", updatedAt: "2026-12-20T06:00:00.000Z", deletedAt: null, ...body };
      companies.set(row.id, row);
      return Response.json({ data: { createCompany: row } }, { status: 201 });
    }
    if (id === undefined) {
      // The deleted rows too, narrowed by the domain and name filters the engine sends.
      const filter = url.searchParams.get("filter") ?? "";
      const domain = /^domainName\.primaryLinkUrl\[eq\]:"(.*)"$/.exec(filter)?.[1];
      const name = /^name\[ilike\]:"%(.*)%"$/.exec(filter)?.[1];
      const rows = [...companies.values(), ...deleted.values()].filter(
        (row) =>
          (domain === undefined || (row.domainName as Json | undefined)?.primaryLinkUrl === domain) &&
          (name === undefined || String(row.name).toLowerCase().includes(name.toLowerCase())),
      );
      return Response.json({ data: { companies: rows }, pageInfo: { hasNextPage: false, endCursor: null } });
    }
    const row = companies.get(id);
    if (row === undefined && deleted.has(id) && request.method === "GET") {
      return Response.json({ statusCode: 400, error: "BadRequestException", messages: ["Connection terminated unexpectedly"] }, { status: 400 });
    }
    if (row === undefined) return Response.json({ statusCode: 404, error: "NotFoundException", messages: ["Record not found"] }, { status: 404 });
    if (request.method === "GET") return Response.json({ data: { company: row } });
    if (request.method === "DELETE") {
      companies.delete(id);
      deleted.set(id, row);
      return Response.json({ data: { deleteCompany: { id } } });
    }
    return Response.json({ statusCode: 405, messages: ["method"] }, { status: 405 });
  })();
}

const authenticate: Authenticator = (_state: AppState, headers: Headers): Promise<Actor> => {
  if (headers.get("authorization") !== `Bearer key-${ADA}`) return Promise.reject(OmzError.unauthorized());
  return Promise.resolve(Actor.apiKey({ key_id: ADA, owner: ADA, scopes: SCOPES }));
};

let url = "";
const home = mkdtempSync(join(tmpdir(), "omz-crm-delete-"));
const listener = Listener.bind("127.0.0.1", 0);
const engineServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: twenty });
const engine = new TwentyEngine({ baseUrl: `http://127.0.0.1:${engineServer.port}`, apiKey: "engine-key", http: new HttpClient({}) });
const state = testState([peopleSpec(), crmSpec(), mcpSpec()], { config: Config.default(), authenticator: authenticate });
const spies: { mockRestore(): void }[] = [];
const refuse = (sql: unknown): Promise<never> => Promise.reject(new Error(`unexpected SQL: ${String(sql)}`));

function command(args: readonly string[]): Command {
  return new Command()
    .args(args)
    .env("HOME", home)
    .env("XDG_CONFIG_HOME", join(home, "config"))
    .env("XDG_CACHE_HOME", join(home, "cache"))
    .env("OMZ_URL", url)
    .env("OMZ_API_KEY", `key-${ADA}`)
    .envRemove("OMZ_PROFILE")
    .envRemove("OMZ_FINGERPRINT")
    .envRemove("OMZ_CONFIG");
}

async function rest(method: string, path: string, body?: unknown): Promise<[number, Value]> {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { authorization: `Bearer key-${ADA}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return [response.status, text === "" ? null : JSON.parse(text)];
}

/** One `omzero mcp` session with one tool call: the call's result. */
async function tool(name: string, args: Value): Promise<Value> {
  const lines = [
    { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "crm-delete", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  ];
  const output = await command(["mcp"]).output(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  const reply = lossy(output.stdout)
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line) as Value)
    .find((one) => one?.id === 1);
  if (reply === undefined) throw new Error(`no reply: ${lossy(output.stderr)}`);
  return reply.result ?? reply.error;
}

beforeAll(async () => {
  setCrmProvider({ state: () => Promise.resolve("ready"), engine: () => Promise.resolve(engine) });
  const tx = { unsafe: refuse };
  spies.push(
    spyOn(state, "db").mockReturnValue({ sql: { unsafe: refuse, begin: (body: (conn: unknown) => Promise<unknown>) => body(tx) } } as never),
    spyOn(audit, "record").mockImplementation((() => Promise.resolve(newId())) as never),
  );
  for (const id of ["people", "crm", "mcp"]) state.module(id)?.setStateInMemory("enabled");
  state.setMode("ready");
  listener.serve(handlerOf(await router(state)));
  url = `http://127.0.0.1:${listener.port()}`;
});

afterAll(async () => {
  setCrmProvider({ state: () => Promise.resolve("off"), engine: () => Promise.resolve(null) });
  await listener.stop();
  await engineServer.stop(true);
  for (const spy of spies) spy.mockRestore();
  rmSync(home, { recursive: true, force: true });
});

test("a company deleted over REST, the CLI or MCP is not found at once over all three, though the engine lags", async () => {
  const deletes: Record<string, (id: string) => Promise<boolean>> = {
    rest: async (id) => (await rest("DELETE", `/api/v1/crm/companies/${id}`))[0] === 204,
    cli: async (id) => (await command(["--json", "crm", "companies", "delete", id]).output()).success,
    mcp: async (id) => (await tool("crm_companies_delete", { id }))?.isError === false,
  };
  for (const [surface, remove] of Object.entries(deletes)) {
    const [status, company] = await rest("POST", "/api/v1/crm/companies", { name: `Example ${surface}`, domain: `${surface}.example.com` });
    expect(status).toBe(201);
    expect(await remove(company.id), surface).toBe(true);
    // The engine still lists it and fails its get, as Twenty does for an error of its own.
    expect(deleted.has(company.id)).toBe(true);
    const [got, body] = await rest("GET", `/api/v1/crm/companies/${company.id}`);
    expect([surface, got, body?.error?.code]).toEqual([surface, 404, "not_found"]);
    const cli = await command(["--json", "crm", "companies", "get", company.id]).output();
    expect([surface, cli.success, lossy(cli.stdout)]).toEqual([surface, false, ""]);
    expect(lossy(cli.stderr)).toContain("404 not_found");
    const called = await tool("crm_companies_get", { id: company.id });
    expect([surface, called?.isError, JSON.stringify(called).includes("not_found")]).toEqual([surface, true, true]);
    const [, page] = await rest("GET", `/api/v1/crm/companies?q=${surface}`);
    expect(page.items.map((item: Value) => item.id)).not.toContain(company.id);
    // Its domain is free again at once.
    const [again] = await rest("POST", "/api/v1/crm/companies", { name: `Example ${surface} again`, domain: `${surface}.example.com` });
    expect([surface, again]).toEqual([surface, 201]);
  }
});
