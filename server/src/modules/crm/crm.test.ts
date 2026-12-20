// The CRM module's routes over an in-memory engine. The OpenAPI and the routes stay in step, every kind round trips,
// and inputs are checked before the engine sees them. Engine failures keep OMZ's error shape and codes, every change
// is in the audit log, and the permissions sit in the catalog in alphabetical module order. Audit tests run
// on a database of their own and skip without `OMZ_TEST_DATABASE_URL`.

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Hono } from "hono";

import { Actor, type AppState, audit, type Authenticator, type OmzEnv, newId } from "../../core/index.ts";
import { ADDED_SINCE_V025, MODULES_ADDED_SINCE_V025, withoutAdditions } from "../../core/openapi-testing.ts";
import { moduleApp, testState } from "../../core/testing.ts";
import type { Value } from "../../cli/tests/support-modules/harness.ts";
import { all } from "../../server/modules.ts";
import { catalog, permissions } from "../identity/auth.ts";
import { type CrmEngine, CrmEngineError, type CrmListQuery, type CrmPage, type CrmRecord } from "./engine.ts";
import { spec } from "./index.ts";
import { type CrmProvider, type CrmState, setCrmProvider } from "./provider.ts";
import { routes } from "./routes.ts";
import { adminRoutes } from "./admin.ts";
import { FakeCrmEngine } from "./fake-engine.ts";

const METHODS = ["get", "put", "post", "patch", "delete"] as const;
const BASE = "/api/v1/crm";
const MISSING = "0193f1a2-0000-7000-8000-0000000000ff";

function user(roles: string[]): Actor {
  return Actor.user({ id: newId(), email: "someone@example.com", roles });
}

const ACTORS: Record<string, Actor> = {
  reader: user(["crm:read"]),
  writer: user(["crm:read", "crm:write"]),
  root: user(["admin"]),
  nobody: user(["expenses:read"]),
};

const authenticate: Authenticator = (_state, headers) => Promise.resolve(ACTORS[headers.get("x-test-actor") ?? ""] ?? Actor.anonymous());

/** The fake engine, keeping every list query it was asked. */
class Recording extends FakeCrmEngine {
  readonly queries: CrmListQuery[] = [];

  override list(kind: Parameters<CrmEngine["list"]>[0], query: CrmListQuery, signal?: AbortSignal): Promise<CrmPage<CrmRecord>> {
    this.queries.push(query);
    return super.list(kind, query, signal);
  }
}

/** An engine whose every call fails with `status` (0: unreachable), on `field` when given. */
function failing(status: number, field?: string): CrmEngine {
  const fail = (): Promise<never> => Promise.reject(new CrmEngineError(status, `engine answered ${status}`, field));
  return { list: fail, get: fail, create: fail, update: fail, remove: fail };
}

function useEngine(engine: CrmEngine | null, state: CrmState = "ready"): void {
  const provider: CrmProvider = { state: () => Promise.resolve(state), engine: () => Promise.resolve(engine) };
  setCrmProvider(provider);
}

async function send(app: Hono<OmzEnv>, who: string | null, method: string, path: string, body?: unknown): Promise<[number, Value]> {
  const headers: Record<string, string> = {};
  if (who !== null) headers["x-test-actor"] = who;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return [response.status, text === "" ? null : JSON.parse(text)];
}

let state: AppState;
let app: Hono<OmzEnv>;

// The routes touch the database only to write one audit entry per change, in a transaction.
// They also look up the OMZ person an owner_id names.
// The database is not what these tests test.
// A fresh one costs a CREATE and a DROP DATABASE, each a cluster checkpoint that can outlast the hook timeout.
// So the transaction is a stand-in that rejects any SQL.
// audit.record keeps its entries here, and the people table is `PEOPLE`.
const logged: { action: string; target: string; actor_id: string | null; data: Value }[] = [];
const spies: { mockRestore(): void }[] = [];
/** OMZ people by id, with whether each is active. */
const ADA = "0193f1a2-0000-7000-8000-00000000ada0";
const BEA = "0193f1a2-0000-7000-8000-00000000bea0";
const GONE = "0193f1a2-0000-7000-8000-00000000901e";
const PEOPLE = new Map([[ADA, true], [BEA, true], [GONE, false]]);
const lookups: unknown[][] = [];

/** The one query the routes make outside a transaction: the person an owner_id names. */
function people(text: string, params: unknown[]): Promise<{ active: boolean }[]> {
  if (text !== "SELECT active FROM omz.people WHERE id = $1") return Promise.reject(new Error(`unexpected SQL: ${text}`));
  lookups.push(params);
  const active = PEOPLE.get(String(params[0]));
  return Promise.resolve(active === undefined ? [] : [{ active }]);
}

beforeAll(() => {
  state = testState([spec()], { authenticator: authenticate });
  const tx = { unsafe: (text: string) => Promise.reject(new Error(`unexpected SQL: ${text}`)) };
  spies.push(
    spyOn(state, "db").mockReturnValue({ sql: { begin: (body: (conn: unknown) => Promise<unknown>) => body(tx), unsafe: people } } as never),
    spyOn(audit, "record").mockImplementation(((conn: unknown, actor: Actor, action: string, target: string, data: unknown) => {
      expect(conn).toBe(tx);
      logged.push({ action, target, actor_id: actor.person() ?? null, data: JSON.parse(JSON.stringify(data)) as Value });
      return Promise.resolve(newId());
    }) as never),
  );
  app = moduleApp(state);
});

afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});

afterEach(() => {
  setCrmProvider({ state: () => Promise.resolve("off"), engine: () => Promise.resolve(null) });
});

describe("crm", () => {
  test("every operation has an id, a summary and a route, and every route an operation", () => {
    const doc = spec().openapi();
    const operations: string[] = [];
    const ids: string[] = [];
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const method of METHODS) {
        const operation = item[method];
        if (operation === undefined) continue;
        expect(operation.summary, `${method} ${path}`).toBeString();
        expect(String(operation.description ?? "").length, `${method} ${path}`).toBeGreaterThan(10);
        expect(operation.tags).toEqual(["CRM"]);
        ids.push(operation.operationId ?? "");
        operations.push(`${method.toUpperCase()} ${path}`);
      }
    }
    const want = ["crm.status", "crm.admin_install", "crm.admin_remove", "crm.admin_purge"];
    for (const kind of ["companies", "people", "deals", "notes"]) {
      for (const verb of ["list", "create", "get", "update", "delete"]) want.push(`crm.${kind}.${verb}`);
    }
    expect(ids.toSorted()).toEqual(want.toSorted());
    const served = [...routes(state).routes, ...adminRoutes(state).routes]
      .filter((route) => route.method !== "ALL")
      .map((route) => `${route.method} ${route.path.replace(/:(\w+)/g, "{$1}")}`);
    expect(served.toSorted()).toEqual(operations.toSorted());
  });

  test("the whole document is named as a 0.3.0 addition", () => {
    const doc = spec().openapi() as { paths: Record<string, unknown>; components?: { schemas?: Record<string, unknown> } };
    expect(MODULES_ADDED_SINCE_V025).toContain("crm");
    expect(ADDED_SINCE_V025.crm?.paths).toEqual(Object.keys(doc.paths).toSorted());
    expect(ADDED_SINCE_V025.crm?.schemas).toEqual(Object.keys(doc.components?.schemas ?? {}).toSorted());
    expect(ADDED_SINCE_V025.crm?.tags).toEqual((spec().openapi().tags ?? []).map((tag) => tag.name));
    const left = withoutAdditions(spec().openapi(), "crm") as { paths: Record<string, unknown>; components?: { schemas?: Record<string, unknown> }; tags?: unknown[] };
    expect(Object.keys(left.paths)).toEqual([]);
    expect(Object.keys(left.components?.schemas ?? {})).toEqual([]);
    expect(left.tags ?? []).toEqual([]);
  });

  test("the module is listed as CRM and its permissions follow expenses:admin, before drive's and the ERP's own, where the golden names them", () => {
    const listed = all().find((one) => one.id === "crm");
    expect(listed?.name).toBe("CRM");
    expect(listed?.migrations).toBeNull();
    // At start, before setup and without a database, as whoami answers then.
    const booted = testState(all());
    expect(booted.mode()).toBe("setup");
    const whoami = permissions(["admin"], catalog(booted));
    const at = whoami.indexOf("crm:read");
    expect(whoami.slice(at - 1, at + 3)).toEqual(["expenses:admin", "crm:read", "crm:write", "crm:admin"]);
    expect(whoami.filter((permission) => permission.startsWith("crm:"))).toEqual(["crm:read", "crm:write", "crm:admin"]);
    const golden = JSON.parse(readFileSync(join(import.meta.dir, "../../../../tests/parity/golden/added-0.3.0.json"), "utf8")) as {
      mcp_frames: { insert: Array<{ array: string; frames: Array<{ tool: string }>; items: Array<{ after: string; value: unknown }> }> };
    };
    const named = golden.mcp_frames.insert.find((entry) => entry.array === "permissions" && entry.frames.some((frame) => frame.tool === "whoami"))?.items ?? [];
    const crm = named.filter((item) => String(item.value).startsWith("crm:"));
    expect(crm.map((item) => item.value)).toEqual(["crm:read", "crm:write", "crm:admin"]);
    for (const item of crm) expect({ value: item.value, after: whoami[whoami.indexOf(item.value as string) - 1] }).toEqual(item);
  });

  test("without an engine every record operation answers 503 crm_unavailable and the status says off", async () => {
    const [code, body] = await send(app, "reader", "GET", `${BASE}/status`);
    expect([code, body]).toEqual([200, { state: "off" }]);
    for (const kind of ["companies", "people", "deals", "notes"]) {
      for (const [method, path, payload] of [
        ["GET", `${BASE}/${kind}`, undefined],
        ["POST", `${BASE}/${kind}`, { name: "Example Corp", first_name: "Ada", body: "Hello", company_id: MISSING }],
        ["GET", `${BASE}/${kind}/${MISSING}`, undefined],
        ["PATCH", `${BASE}/${kind}/${MISSING}`, {}],
        ["DELETE", `${BASE}/${kind}/${MISSING}`, undefined],
      ] as const) {
        const [status, answer] = await send(app, "root", method, path, payload);
        expect([method, path, status, answer?.error?.code]).toEqual([method, path, 503, "crm_unavailable"]);
      }
    }
  });

  test("the status passes the provider's state through", async () => {
    for (const one of ["ready", "installing", "off", "unreachable"] as const) {
      useEngine(null, one);
      expect(await send(app, "reader", "GET", `${BASE}/status`)).toEqual([200, { state: one }]);
    }
  });

  test("reading needs crm:read, changing crm:write, the admin routes crm:admin", async () => {
    useEngine(new FakeCrmEngine());
    expect((await send(app, null, "GET", `${BASE}/companies`))[0]).toBe(401);
    const [denied, deniedBody] = await send(app, "nobody", "GET", `${BASE}/companies`);
    expect([denied, deniedBody.error.code]).toEqual([403, "forbidden"]);
    expect((await send(app, "nobody", "GET", `${BASE}/status`))[0]).toBe(403);
    expect((await send(app, "reader", "GET", `${BASE}/companies`))[0]).toBe(200);
    expect((await send(app, "reader", "POST", `${BASE}/companies`, { name: "Example Corp" }))[0]).toBe(403);
    expect((await send(app, "reader", "PATCH", `${BASE}/companies/${MISSING}`, { name: "Example Corp" }))[0]).toBe(403);
    expect((await send(app, "reader", "DELETE", `${BASE}/companies/${MISSING}`))[0]).toBe(403);
    expect((await send(app, "writer", "POST", `${BASE}/admin/install`))[0]).toBe(403);
    expect((await send(app, "writer", "POST", `${BASE}/admin/remove`))[0]).toBe(403);
    expect((await send(app, "writer", "POST", `${BASE}/admin/purge`, { confirm: "crm" }))[0]).toBe(403);
  });

  test("inputs are checked before the engine sees them", async () => {
    const engine = new FakeCrmEngine();
    useEngine(engine);
    const cases: [string, unknown, number, string, string | undefined][] = [
      ["companies", {}, 422, "invalid_body", undefined],
      ["companies", { name: "  " }, 400, "required", "name"],
      ["companies", { name: 7 }, 422, "invalid_body", undefined],
      ["people", { last_name: "Example" }, 422, "invalid_body", undefined],
      ["people", { first_name: "" }, 400, "required", "first_name"],
      ["people", { first_name: "Ada", company_id: "nope" }, 422, "invalid_body", undefined],
      ["deals", { stage: "new" }, 422, "invalid_body", undefined],
      ["deals", { name: "Renewal", stage: "won" }, 422, "invalid_body", undefined],
      ["deals", { name: "Renewal", amount: "12" }, 422, "invalid_body", undefined],
      ["deals", { name: "Renewal", currency: "dollars" }, 400, "invalid_currency", "currency"],
      ["deals", { name: "Renewal", close_date: "2026-02-30" }, 400, "invalid_date", "close_date"],
      ["deals", { name: "Renewal", close_date: "12/01/2026" }, 400, "invalid_date", "close_date"],
      ["notes", { body: "Hello" }, 400, "one_target", "company_id"],
      ["notes", { body: "Hello", company_id: MISSING, deal_id: MISSING }, 400, "one_target", "company_id"],
      ["notes", { body: " ", person_id: MISSING }, 400, "required", "body"],
      ["notes", { company_id: MISSING }, 422, "invalid_body", undefined],
    ];
    for (const [kind, body, status, code, field] of cases) {
      const [got, answer] = await send(app, "writer", "POST", `${BASE}/${kind}`, body);
      expect([kind, body, got, answer.error.code]).toEqual([kind, body, status, code]);
      if (field !== undefined) expect(Object.keys(answer.error.fields ?? {})).toEqual([field]);
    }
    const [patched, patchedBody] = await send(app, "writer", "PATCH", `${BASE}/deals/${MISSING}`, { currency: "x" });
    expect([patched, patchedBody.error.code]).toEqual([400, "invalid_currency"]);
    const [badId, badIdBody] = await send(app, "reader", "GET", `${BASE}/people/nope`);
    expect([badId, badIdBody.error.code]).toEqual([400, "bad_request"]);
    expect(engine.calls.filter((call) => !call.startsWith("get "))).toEqual([]);
  });

  test("companies, people, deals and notes round trip, with defaults and null clearing", async () => {
    useEngine(new FakeCrmEngine());
    const [made, company] = await send(app, "writer", "POST", `${BASE}/companies`, { name: " Example Corp ", domain: "example.com" });
    expect([made, company.name, company.domain]).toEqual([201, "Example Corp", "example.com"]);
    const [, person] = await send(app, "writer", "POST", `${BASE}/people`, { first_name: "Ada", last_name: "Example", email: "ada@example.com", company_id: company.id });
    expect([person.first_name, person.last_name, person.email, person.phone, person.company_id]).toEqual(["Ada", "Example", "ada@example.com", null, company.id]);
    const [, deal] = await send(app, "writer", "POST", `${BASE}/deals`, { name: "Renewal", amount: 1200.5, currency: "eur", close_date: "2027-01-31", company_id: company.id, person_id: person.id });
    expect([deal.stage, deal.amount, deal.currency, deal.close_date]).toEqual(["new", 1200.5, "EUR", "2027-01-31"]);
    const [, plain] = await send(app, "writer", "POST", `${BASE}/deals`, { name: "Pilot" });
    expect([plain.stage, plain.amount, plain.currency, plain.close_date]).toEqual(["new", null, "USD", null]);
    const [, note] = await send(app, "writer", "POST", `${BASE}/notes`, { body: "Met at the fair", deal_id: deal.id });
    expect([note.title, note.body, note.company_id, note.person_id, note.deal_id]).toEqual(["", "Met at the fair", null, null, deal.id]);

    expect(await send(app, "reader", "GET", `${BASE}/companies/${company.id}`)).toEqual([200, company]);
    const [, moved] = await send(app, "writer", "PATCH", `${BASE}/deals/${deal.id}`, { stage: "proposal", amount: null, close_date: null });
    expect([moved.stage, moved.amount, moved.close_date, moved.name]).toEqual(["proposal", null, null, "Renewal"]);
    const [, cleared] = await send(app, "writer", "PATCH", `${BASE}/people/${person.id}`, { email: null, company_id: null, job_title: "Buyer" });
    expect([cleared.email, cleared.company_id, cleared.job_title, cleared.first_name]).toEqual([null, null, "Buyer", "Ada"]);
    const [, renamed] = await send(app, "writer", "PATCH", `${BASE}/notes/${note.id}`, { title: "Fair", body: "Met at the spring fair" });
    expect([renamed.title, renamed.body, renamed.deal_id]).toEqual(["Fair", "Met at the spring fair", deal.id]);

    const [listed, page] = await send(app, "reader", "GET", `${BASE}/deals?stage=proposal`);
    expect([listed, page.items.map((item: Value) => item.id), page.next_cursor]).toEqual([200, [deal.id], null]);
    expect((await send(app, "reader", "GET", `${BASE}/notes?deal_id=${deal.id}`))[1].items.map((item: Value) => item.id)).toEqual([note.id]);
    expect((await send(app, "reader", "GET", `${BASE}/companies?q=example`))[1].items.map((item: Value) => item.id)).toEqual([company.id]);

    for (const [kind, id] of [["notes", note.id], ["deals", deal.id], ["deals", plain.id], ["people", person.id], ["companies", company.id]]) {
      const [gone, nothing] = await send(app, "writer", "DELETE", `${BASE}/${kind}/${id}`);
      expect([gone, nothing]).toEqual([204, null]);
      const [after, body] = await send(app, "reader", "GET", `${BASE}/${kind}/${id}`);
      expect([after, body.error.code]).toEqual([404, "not_found"]);
    }
  });

  test("lists pass a page size of 1 to 200, 50 by default, the cursor and the filters to the engine", async () => {
    const engine = new Recording();
    useEngine(engine);
    for (let n = 0; n < 3; n += 1) await send(app, "writer", "POST", `${BASE}/companies`, { name: `Example ${n}` });
    await send(app, "reader", "GET", `${BASE}/companies`);
    await send(app, "reader", "GET", `${BASE}/companies?limit=500`);
    await send(app, "reader", "GET", `${BASE}/companies?limit=0`);
    const [, first] = await send(app, "reader", "GET", `${BASE}/companies?limit=2`);
    expect(first.items).toHaveLength(2);
    const [, second] = await send(app, "reader", "GET", `${BASE}/companies?limit=2&cursor=${first.next_cursor}`);
    expect([second.items.length, second.next_cursor]).toEqual([1, null]);
    expect(engine.queries.map((query) => query.limit)).toEqual([50, 200, 1, 2, 2]);
    expect(engine.queries.at(-1)?.cursor).toBe(first.next_cursor);
    const [bad, badBody] = await send(app, "reader", "GET", `${BASE}/companies?limit=many`);
    expect([bad, badBody.error.code]).toEqual([400, "bad_request"]);
    await send(app, "reader", "GET", `${BASE}/notes?company_id=${MISSING}&person_id=${MISSING}&q=fair`);
    expect(engine.queries.at(-1)).toEqual({ limit: 50, q: "fair", company_id: MISSING, person_id: MISSING });
    await send(app, "reader", "GET", `${BASE}/people?company_id=${MISSING}&person_id=${MISSING}`);
    expect(engine.queries.at(-1)).toEqual({ limit: 50, company_id: MISSING });
    await send(app, "reader", "GET", `${BASE}/deals?company_id=${MISSING}&person_id=${MISSING}&stage=new`);
    expect(engine.queries.at(-1)).toEqual({ limit: 50, stage: "new", company_id: MISSING, person_id: MISSING });
    await send(app, "reader", "GET", `${BASE}/companies?company_id=${MISSING}`);
    expect(engine.queries.at(-1)).toEqual({ limit: 50 });
    const [stage, stageBody] = await send(app, "reader", "GET", `${BASE}/deals?stage=won`);
    expect([stage, stageBody.error.code]).toEqual([400, "bad_request"]);
  });

  test("engine failures keep OMZ's error shape: unreachable, refused credentials and engine faults are 503, refused input 400 on its field", async () => {
    for (const [failure, field, status, code, fields] of [
      [0, undefined, 503, "crm_unavailable", undefined],
      [401, undefined, 503, "crm_unavailable", undefined],
      [403, undefined, 503, "crm_unavailable", undefined],
      [500, undefined, 503, "crm_unavailable", undefined],
      [502, undefined, 503, "crm_unavailable", undefined],
      [503, undefined, 503, "crm_unavailable", undefined],
      [429, undefined, 503, "crm_unavailable", undefined],
      [404, undefined, 404, "not_found", undefined],
      [400, "phone", 400, "invalid_field", ["phone"]],
      [400, undefined, 400, "bad_request", undefined],
      [409, undefined, 409, "conflict", undefined],
    ] as const) {
      useEngine(failing(failure, field));
      const [got, body] = await send(app, "writer", "POST", `${BASE}/people`, { first_name: "Ada" });
      expect([failure, got, body.error.code, typeof body.error.message]).toEqual([failure, status, code, "string"]);
      expect(fields === undefined ? undefined : Object.keys(body.error.fields ?? {})).toEqual(fields === undefined ? undefined : [...fields]);
    }
    useEngine(new FakeCrmEngine());
    const [linked, linkedBody] = await send(app, "writer", "POST", `${BASE}/people`, { first_name: "Ada", company_id: MISSING });
    expect([linked, linkedBody.error.code, Object.keys(linkedBody.error.fields ?? {})]).toEqual([400, "invalid_field", ["company_id"]]);
    for (const [method, payload] of [["GET", undefined], ["PATCH", { name: "Example Corp" }], ["DELETE", undefined]] as const) {
      const [got, body] = await send(app, "writer", method, `${BASE}/companies/${MISSING}`, payload);
      expect([method, got, body.error.code]).toEqual([method, 404, "not_found"]);
    }
  });

  test("an engine failure is a 503 with a warning that keeps the engine's words; a refused input is no failure", async () => {
    const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
    const original = process.stderr.write.bind(process.stderr);
    let captured = "";
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
    try {
      useEngine(failing(502));
      const [got, body] = await send(app, "reader", "GET", `${BASE}/companies/${MISSING}`);
      expect([got, body.error.code]).toEqual([503, "crm_unavailable"]);
      const warned = captured.replace(ansi, "").split("\n").find((line) => line.includes(" WARN omz_crm::routes: "));
      expect(warned).toBeDefined();
      // The kind, the engine's status and its own words.
      for (const part of [" kind=companies", " status=502", " error=engine answered 502"]) expect(warned).toContain(part);
      captured = "";
      useEngine(failing(400, "phone"));
      const [refused] = await send(app, "writer", "POST", `${BASE}/people`, { first_name: "Ada" });
      expect(refused).toBe(400);
      expect(captured).not.toContain("omz_crm::routes");
    } finally {
      process.stderr.write = original;
    }
  });

  test("deleting a company, person or deal deletes the notes on it, and only those", async () => {
    const engine = new FakeCrmEngine();
    useEngine(engine);
    const [, company] = await send(app, "writer", "POST", `${BASE}/companies`, { name: "Example Corp" });
    const [, person] = await send(app, "writer", "POST", `${BASE}/people`, { first_name: "Ada", company_id: company.id });
    const [, deal] = await send(app, "writer", "POST", `${BASE}/deals`, { name: "Renewal", company_id: company.id, person_id: person.id });
    const notes: Record<string, string[]> = { company: [], person: [], deal: [] };
    for (let n = 0; n < 3; n += 1) {
      notes.company?.push((await send(app, "writer", "POST", `${BASE}/notes`, { body: `On the company ${n}`, company_id: company.id }))[1].id);
      notes.person?.push((await send(app, "writer", "POST", `${BASE}/notes`, { body: `On the person ${n}`, person_id: person.id }))[1].id);
      notes.deal?.push((await send(app, "writer", "POST", `${BASE}/notes`, { body: `On the deal ${n}`, deal_id: deal.id }))[1].id);
    }
    const left = async (): Promise<string[]> => (await send(app, "reader", "GET", `${BASE}/notes`))[1].items.map((item: Value) => item.id).toSorted();
    expect((await send(app, "writer", "DELETE", `${BASE}/deals/${deal.id}`))[0]).toBe(204);
    expect(await left()).toEqual([...(notes.company ?? []), ...(notes.person ?? [])].toSorted());
    expect((await send(app, "writer", "DELETE", `${BASE}/people/${person.id}`))[0]).toBe(204);
    expect(await left()).toEqual([...(notes.company ?? [])].toSorted());
    expect((await send(app, "writer", "DELETE", `${BASE}/companies/${company.id}`))[0]).toBe(204);
    expect(await left()).toEqual([]);
    const [again, againBody] = await send(app, "writer", "DELETE", `${BASE}/companies/${company.id}`);
    expect([again, againBody.error.code]).toEqual([404, "not_found"]);
  });

  test("every create, update and delete is in the audit log as crm.<kind>.<verb> on crm:<kind>:<id>", async () => {
    useEngine(new FakeCrmEngine());
    const before = logged.length;
    const [, company] = await send(app, "writer", "POST", `${BASE}/companies`, { name: "Example Corp" });
    const [, deal] = await send(app, "writer", "POST", `${BASE}/deals`, { name: "Renewal", company_id: company.id });
    await send(app, "writer", "PATCH", `${BASE}/deals/${deal.id}`, { stage: "meeting" });
    const [, note] = await send(app, "writer", "POST", `${BASE}/notes`, { body: "Call back", deal_id: deal.id });
    await send(app, "writer", "DELETE", `${BASE}/deals/${deal.id}`);
    await send(app, "writer", "DELETE", `${BASE}/companies/${company.id}`);
    await send(app, "writer", "DELETE", `${BASE}/companies/${company.id}`);
    await send(app, "reader", "GET", `${BASE}/companies`);
    const rows = logged.slice(before).filter((row) => row.action.startsWith("crm."));
    expect(rows.map((row) => [row.action, row.target])).toEqual([
      ["crm.companies.create", `crm:companies:${company.id}`],
      ["crm.deals.create", `crm:deals:${deal.id}`],
      ["crm.deals.update", `crm:deals:${deal.id}`],
      ["crm.notes.create", `crm:notes:${note.id}`],
      ["crm.notes.delete", `crm:notes:${note.id}`],
      ["crm.deals.delete", `crm:deals:${deal.id}`],
      ["crm.companies.delete", `crm:companies:${company.id}`],
    ]);
    expect(rows.every((row) => row.actor_id === ACTORS.writer?.person())).toBe(true);
    expect(rows[2]?.data).toEqual({ fields: ["stage"], name: "Renewal" });
    expect(rows[5]?.data).toEqual({ notes: 1, name: "Renewal" });
  });

  test("each audit entry keeps the record's name, so a deleted record is still named in the log", async () => {
    useEngine(new FakeCrmEngine());
    const before = logged.length;
    const [, company] = await send(app, "writer", "POST", `${BASE}/companies`, { name: "Example Corp" });
    await send(app, "writer", "PATCH", `${BASE}/companies/${company.id}`, { name: "Example Corporation" });
    const [, person] = await send(app, "writer", "POST", `${BASE}/people`, { first_name: "Lin", last_name: "Example" });
    const [, note] = await send(app, "writer", "POST", `${BASE}/notes`, { title: "Kickoff", body: "Call back", company_id: company.id });
    await send(app, "writer", "DELETE", `${BASE}/notes/${note.id}`);
    await send(app, "writer", "DELETE", `${BASE}/people/${person.id}`);
    await send(app, "writer", "DELETE", `${BASE}/companies/${company.id}`);
    const rows = logged.slice(before).filter((row) => row.action.startsWith("crm."));
    expect(rows.map((row) => [row.action, (row.data as Record<string, unknown> | null)?.["name"]])).toEqual([
      ["crm.companies.create", "Example Corp"],
      ["crm.companies.update", "Example Corporation"],
      ["crm.people.create", "Lin Example"],
      ["crm.notes.create", "Kickoff"],
      ["crm.notes.delete", "Kickoff"],
      ["crm.people.delete", "Lin Example"],
      ["crm.companies.delete", "Example Corporation"],
    ]);
  });
  test("an owner is an OMZ person: set on create, handed over and cleared with PATCH, and lists narrow by owner", async () => {
    const engine = new Recording();
    useEngine(engine);
    const [made, company] = await send(app, "writer", "POST", `${BASE}/companies`, { name: "Example Corp", owner_id: ADA });
    expect([made, company.owner_id]).toEqual([201, ADA]);
    const [, none] = await send(app, "writer", "POST", `${BASE}/companies`, { name: "Sample Inc" });
    expect(none.owner_id).toBeNull();
    const [, deal] = await send(app, "writer", "POST", `${BASE}/deals`, { name: "Renewal", owner_id: BEA, company_id: company.id });
    expect([deal.owner_id, deal.stage]).toEqual([BEA, "new"]);
    const [, nobody] = await send(app, "writer", "POST", `${BASE}/deals`, { name: "Pilot", owner_id: null });
    expect(nobody.owner_id).toBeNull();

    const [handed, handedBody] = await send(app, "writer", "PATCH", `${BASE}/companies/${company.id}`, { owner_id: BEA });
    expect([handed, handedBody.owner_id, handedBody.name]).toEqual([200, BEA, "Example Corp"]);
    const [, renamed] = await send(app, "writer", "PATCH", `${BASE}/deals/${deal.id}`, { name: "Renewal 2027" });
    expect([renamed.owner_id, renamed.name]).toEqual([BEA, "Renewal 2027"]);
    const [cleared, clearedBody] = await send(app, "writer", "PATCH", `${BASE}/deals/${deal.id}`, { owner_id: null });
    expect([cleared, clearedBody.owner_id]).toEqual([200, null]);
    expect(await send(app, "reader", "GET", `${BASE}/deals/${deal.id}`)).toEqual([200, clearedBody]);

    const ids = async (path: string): Promise<string[]> => (await send(app, "reader", "GET", path))[1].items.map((item: Value) => item.id);
    expect(await ids(`${BASE}/companies?owner_id=${BEA}`)).toEqual([company.id]);
    expect(engine.queries.at(-1)).toEqual({ limit: 50, owner_id: BEA });
    expect(await ids(`${BASE}/companies?owner_id=${ADA}`)).toEqual([]);
    await send(app, "writer", "PATCH", `${BASE}/deals/${deal.id}`, { owner_id: ADA });
    expect(await ids(`${BASE}/deals?owner_id=${ADA}&stage=new`)).toEqual([deal.id]);
    expect(engine.queries.at(-1)).toEqual({ limit: 50, stage: "new", owner_id: ADA });
    // People and notes have no owner: the filter is not theirs to pass on.
    await send(app, "reader", "GET", `${BASE}/people?owner_id=${ADA}`);
    expect(engine.queries.at(-1)).toEqual({ limit: 50 });
    const [bad, badBody] = await send(app, "reader", "GET", `${BASE}/deals?owner_id=nope`);
    expect([bad, badBody.error.code]).toEqual([400, "bad_request"]);
    expect(logged.filter((row) => row.target === `crm:companies:${company.id}`).map((row) => row.data)).toEqual([
      { fields: ["name", "domain", "owner_id"], name: "Example Corp" },
      { fields: ["owner_id"], name: "Example Corp" },
    ]);
  });

  test("an owner_id that names nobody, or someone no longer active, is 400 invalid_field before the engine sees it", async () => {
    const engine = new FakeCrmEngine();
    useEngine(engine);
    lookups.length = 0;
    for (const [method, path, body] of [
      ["POST", `${BASE}/companies`, { name: "Example Corp", owner_id: MISSING }],
      ["POST", `${BASE}/deals`, { name: "Renewal", owner_id: GONE }],
    ] as const) {
      const [status, answer] = await send(app, "writer", method, path, body);
      expect([path, status, answer.error.code, Object.keys(answer.error.fields ?? {})]).toEqual([path, 400, "invalid_field", ["owner_id"]]);
    }
    expect(lookups).toEqual([[MISSING], [GONE]]);
    expect(engine.calls).toEqual([]);
    const [shape, shapeBody] = await send(app, "writer", "POST", `${BASE}/companies`, { name: "Example Corp", owner_id: "ada" });
    expect([shape, shapeBody.error.code]).toEqual([422, "invalid_body"]);

    // A record owned by someone who has since left: editing it keeps them, handing it to them again is refused.
    const kept = await engine.create("deals", { name: "Kept", owner_id: GONE });
    const other = await engine.create("deals", { name: "Other", owner_id: ADA });
    engine.calls.length = 0;
    const [same, sameBody] = await send(app, "writer", "PATCH", `${BASE}/deals/${kept.id}`, { name: "Kept 2", owner_id: GONE });
    expect([same, sameBody.owner_id, sameBody.name]).toEqual([200, GONE, "Kept 2"]);
    const [moved, movedBody] = await send(app, "writer", "PATCH", `${BASE}/deals/${other.id}`, { owner_id: GONE });
    expect([moved, movedBody.error.code, Object.keys(movedBody.error.fields ?? {})]).toEqual([400, "invalid_field", ["owner_id"]]);
    const [unknown, unknownBody] = await send(app, "writer", "PATCH", `${BASE}/deals/${other.id}`, { owner_id: MISSING });
    expect([unknown, unknownBody.error.code, Object.keys(unknownBody.error.fields ?? {})]).toEqual([400, "invalid_field", ["owner_id"]]);
    expect(engine.calls).toEqual(["get deals", "update deals", "get deals"]);
    expect(await engine.get("deals", other.id)).toMatchObject({ owner_id: ADA });
    // Notes and people take no owner.
    const [, person] = await send(app, "writer", "POST", `${BASE}/people`, { first_name: "Ada", owner_id: MISSING });
    expect(Object.keys(person)).not.toContain("owner_id");
  });
});
