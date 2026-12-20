// End-to-end PostgreSQL tests of sharing: space and page access, link resolution and the db_busy answer of a held
// row lock. Each test walks one flow end to end.
import { randomUUIDv7 } from "bun";
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import {
  Actor,
  AppState,
  Config,
  Db,
  onError,
  setupAuthenticator,
  type Membership,
  type ModuleSpec,
  type OmzEnv,
  type Sql,
} from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import { spec as identitySpec } from "../identity/index.ts";
import { spec as notifySpec } from "../notify/index.ts";
import { spec as peopleSpec } from "../people/index.ts";

import { spec } from "./index.ts";

/** Each test creates a database, migrates it and walks a whole flow; one waits on the 3 s lock timeout. */
const TIMEOUT = 300_000; // ms

/** `Uuid::from_u128(n)` in hyphenated form. */
function fromU128(n: number): string {
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const ADA = fromU128(0xa1);
const BOB = fromU128(0xb2);
const CAROL = fromU128(0xc3);
const ROOT = fromU128(0xd4);
const ENG = fromU128(0x100);

const OK = 200;
const BAD_REQUEST = 400;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const CONFLICT = 409;
const SERVICE_UNAVAILABLE = 503;

type Json = unknown;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** `value[a][b]…` as serde_json's `Index`: a missing key, a non-object or an out-of-range index is `null`. */
function at(value: Json, ...path: (string | number)[]): Json {
  let current: Json = value;
  for (const step of path) {
    if (typeof step === "number") {
      if (!Array.isArray(current) || step >= current.length) return null;
      current = current[step] as Json;
    } else {
      if (current === null || typeof current !== "object" || Array.isArray(current)) return null;
      const next = (current as Record<string, Json>)[step];
      if (next === undefined) return null;
      current = next;
    }
  }
  return current;
}

/** `v["error"]["code"].as_str().unwrap_or_default()`. */
function code(v: Json): string {
  const found = at(v, "error", "code");
  return typeof found === "string" ? found : "";
}

/** `as_str()`: the string or null. */
function asStr(v: Json): string | null {
  return typeof v === "string" ? v : null;
}

/** `as_bool()`: the boolean or null. */
function asBool(v: Json): boolean | null {
  return typeof v === "boolean" ? v : null;
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

function isClientError(status: number): boolean {
  return status >= 400 && status < 500;
}

function person(id: string): string {
  return `person:${id}`;
}

/** The grants of an access answer as sorted (principal, level) pairs. */
function levels(v: Json): [string, string][] {
  const list = at(v, "grants");
  if (!Array.isArray(list)) throw new Error(`no grants: ${JSON.stringify(v)}`);
  const out: [string, string][] = list.map((g) => [String(at(g, "principal")), String(at(g, "level"))]);
  out.sort((a, b) => Buffer.compare(Buffer.from(a.join("\0")), Buffer.from(b.join("\0"))));
  return out;
}

/** `form_urlencoded::byte_serialize`. */
function urlencoding(s: string): string {
  let out = "";
  for (const byte of Buffer.from(s, "utf8")) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9*\-._]/.test(ch)) {
      out += ch;
    } else if (byte === 0x20) {
      out += "+";
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

class TestDb {
  private constructor(
    private readonly temp: TempDb,
    readonly name: string,
    readonly url: string,
  ) {}

  static async create(): Promise<TestDb | null> {
    const temp = await TempDb.create();
    return temp === null ? null : new TestDb(temp, temp.name, temp.url);
  }

  async close(): Promise<void> {
    await this.temp.drop();
  }
}

function modules(): ModuleSpec[] {
  return [identitySpec(), peopleSpec(), notifySpec(), spec()];
}

async function membership(_state: AppState, _person: string): Promise<Membership> {
  return { email: "", groups: [] };
}

function actor(id: string): Actor {
  const roles = ["docs:read", "docs:write"];
  if (id === ROOT) {
    roles.push("admin");
  }
  return Actor.user({ id, email: "", roles });
}

/** The actor of each request the tests send, as the Rust tests put it in the request extensions. */
const actors = new WeakMap<Request, Actor>();

class App {
  constructor(
    readonly db: TestDb,
    readonly router: Hono<OmzEnv>,
    readonly pool: Sql,
  ) {}

  async send(
    who: string,
    [method, uri]: [Method, string],
    body: Json | undefined,
    ifMatch: string | null,
  ): Promise<[number, Json, string]> {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (ifMatch !== null) {
      headers["if-match"] = ifMatch;
    }
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    const request = new Request(`http://localhost${uri}`, init);
    actors.set(request, actor(who));
    const response = await this.router.request(request);
    const status = response.status;
    const etag = response.headers.get("etag") ?? "";
    const bytes = await response.text();
    let value: Json;
    try {
      value = JSON.parse(bytes) as Json;
    } catch {
      value = null;
    }
    return [status, value, etag];
  }

  async call(who: string, method: Method, uri: string, body?: Json): Promise<[number, Json]> {
    const [status, value] = await this.send(who, [method, uri], body, null);
    return [status, value];
  }

  async ok(who: string, method: Method, uri: string, body?: Json): Promise<Json> {
    const [status, value] = await this.call(who, method, uri, body);
    if (!isSuccess(status)) {
      throw new Error(`${method} ${uri}: ${status} ${JSON.stringify(value)}`);
    }
    return value;
  }

  async page(who: string, key: string, title: string, parent: string | null): Promise<string> {
    const body = {
      space_key: key,
      title,
      parent_id: parent,
      format: "markdown",
      content: `# ${title}\n\nbody of ${title}`,
    };
    const made = await this.ok(who, "POST", "/api/v1/docs/pages", body);
    return String(at(made, "id"));
  }

  async count(sql: string, id: string): Promise<number> {
    const rows = (await this.pool.unsafe(sql, [id]).values()) as unknown as unknown[][];
    return Number(rows[0]?.[0]);
  }

  async shares(who: string): Promise<number> {
    const rows = (await this.pool
      .unsafe("SELECT count(*) FROM omz.notify_inbox WHERE person_id = $1 AND kind = 'docs.share'", [who])
      .values()) as unknown as unknown[][];
    return Number(rows[0]?.[0]);
  }

  async close(): Promise<void> {
    await this.pool.end({ timeout: 5 });
    await this.db.close();
  }
}

async function makeApp(): Promise<App | null> {
  const db = await TestDb.create();
  if (db === null) {
    return null;
  }
  try {
    const state = new AppState(Config.default(), modules(), setupAuthenticator);
    await state.attachDb(await Db.connect(db.url));
    state.setMembership(membership);
    const pool = state.db().sql;
    await pool.unsafe("INSERT INTO omz.people_departments (id, name) VALUES ($1, 'Engineering')", [ENG]);
    await pool.unsafe(
      "INSERT INTO omz.people (id, email, name, department_id, active) " +
        "SELECT id, lower(name) || '@example.org', name, dept, true " +
        "FROM unnest($1::uuid[], $2::text[], $3::uuid[]) AS t(id, name, dept)",
      [
        [ADA, BOB, CAROL, ROOT],
        ["Ada", "Bob", "Carol", "Root"],
        [ENG, ENG, null, null],
      ] as never,
    );
    const router = new Hono<OmzEnv>();
    router.use("*", async (c, next) => {
      const who = actors.get(c.req.raw);
      if (who !== undefined) {
        c.set("actor", who);
      }
      await next();
    });
    router.onError(onError);
    router.route("/", spec().routes(state));
    return new App(db, router, pool);
  } catch (error) {
    await db.close();
    throw error;
  }
}

/** Builds the app, runs `body` and always drops the database. */
async function withApp(body: (made: App) => Promise<void>): Promise<void> {
  const made = await makeApp();
  if (made === null) {
    return;
  }
  try {
    await body(made);
  } finally {
    await made.close();
  }
}

const SPACE = "/api/v1/docs/spaces/ENG/access";

function grant(p: string, l: string): { principal: string; level: string } {
  return { principal: p, level: l };
}

/** The resolve route for `link`. */
function q(link: string): string {
  return `/api/v1/docs/resolve?url=${urlencoding(link)}`;
}

async function spaceRefusals(app: App): Promise<void> {
  const cases: [string, Json, string][] = [
    [ADA, { grants: [grant(person(BOB), "admin")] }, "docs_acl_lockout"],
    [ADA, { grants: [grant(person(BOB), "admin")], force: true }, "docs_acl_lockout"],
    [ADA, { grants: [grant("everyone", "edit"), grant(person(ADA), "edit")] }, "docs_acl_no_admin"],
    [ADA, { grants: [] }, "docs_acl_no_admin"],
    [ROOT, { grants: [grant(person(ADA), "admin")] }, "docs_acl_lockout"],
    [ROOT, { grants: [grant("everyone", "view")], force: true }, "docs_acl_no_admin"],
    [ADA, { grants: [grant(person(ADA), "admin")], if_match: '"stale"' }, "docs_access_stale"],
  ];
  for (const [who, body, want] of cases) {
    const [status, v] = await app.call(who, "PUT", SPACE, body);
    expect([JSON.stringify(body), status, code(v)]).toEqual([JSON.stringify(body), CONFLICT, want]);
  }
  {
    const [status, v] = await app.call(BOB, "PUT", SPACE, { grants: [] });
    expect([status, code(v)]).toEqual([FORBIDDEN, "docs_level_required"]);
  }
  {
    const body = { grants: [grant(person(ADA), "admin")] };
    const [status, v] = await app.send(ADA, ["PUT", SPACE], body, 'W/"stale"');
    expect([status, code(v)]).toEqual([CONFLICT, "docs_access_stale"]);
  }
  const body = { grants: [grant(person(ADA), "admin")], extra: 1 };
  const [status] = await app.call(ADA, "PUT", SPACE, body);
  expect(isClientError(status)).toBe(true);
}

async function bobRefusals(app: App, uri: string): Promise<void> {
  const refused: Json[] = [
    { restricted: true, grants: [] },
    { restricted: true },
    { restricted: true, grants: [{ principal: person(CAROL), level: "admin" }] },
    { restricted: true, grants: [{ principal: person(BOB), level: "edit" }], force: true },
    { restricted: false },
  ];
  for (const body of refused) {
    const [status, v] = await app.call(BOB, "PUT", uri, body);
    expect([JSON.stringify(body), status, code(v)]).toEqual([JSON.stringify(body), CONFLICT, "docs_acl_lockout"]);
  }
  const [status, v] = await app.call(CAROL, "PUT", uri, { restricted: false });
  expect([status, JSON.stringify(v)]).toEqual([NOT_FOUND, JSON.stringify(v)]);
}

describe("access pg tests", () => {
  test(
    "space access is read by viewers and replaced by admins keeping one",
    async () => {
      await withApp(async (app) => {
        await app.ok(ADA, "POST", "/api/v1/docs/spaces", { key: "ENG", name: "Eng" });
        const [status, read, headerTag] = await app.send(ADA, ["GET", SPACE], undefined, null);
        expect(status).toBe(OK);
        expect(asStr(at(read, "etag"))).toBe(headerTag);
        expect([asStr(at(read, "my_level")), asBool(at(read, "can_manage"))]).toEqual(["admin", true]);
        const department = `department:${ENG}`;
        expect(levels(read)).toEqual([
          [department, "edit"],
          ["everyone", "view"],
          [person(ADA), "admin"],
        ]);
        const bob = await app.ok(BOB, "GET", SPACE);
        expect([asStr(at(bob, "my_level")), asBool(at(bob, "can_manage"))]).toEqual(["edit", false]);
        expect(at(bob, "etag")).toEqual(at(read, "etag"));
        await spaceRefusals(app);
        const unchanged = await app.ok(ADA, "GET", SPACE);
        expect(at(unchanged, "etag")).toEqual(at(read, "etag"));
        const body = {
          grants: [
            { principal: `Person:${ADA.toUpperCase()}`, level: "admin" },
            { principal: person(CAROL), level: "view" },
          ],
          if_match: at(read, "etag"),
        };
        const [status2, after, tag] = await app.send(ADA, ["PUT", SPACE], body, null);
        expect([status2, JSON.stringify(after)]).toEqual([OK, JSON.stringify(after)]);
        expect(asStr(at(after, "etag"))).toBe(tag);
        expect(at(after, "etag")).not.toEqual(at(read, "etag"));
        expect(levels(after)).toEqual([
          [person(ADA), "admin"],
          [person(CAROL), "view"],
        ]);
        expect((after as Record<string, Json>)["stored_pending"]).toBeUndefined();
        expect([await app.shares(CAROL), await app.shares(BOB), await app.shares(ADA)]).toEqual([1, 0, 0]);
        const [status3] = await app.call(BOB, "GET", "/api/v1/docs/spaces/ENG");
        expect(status3).toBe(NOT_FOUND);
        const audits = await app.count(
          "SELECT count(*) FROM omz.audit_log WHERE action = 'docs.space_access_changed' AND target LIKE $1",
          "space:%",
        );
        expect(audits).toBe(1);
        const forcedBody = { grants: [{ principal: person(CAROL), level: "admin" }], force: true };
        const forced = await app.ok(ROOT, "PUT", SPACE, forcedBody);
        expect(levels(forced)).toEqual([[person(CAROL), "admin"]]);
        const [status4] = await app.call(ADA, "GET", SPACE);
        expect(status4).toBe(NOT_FOUND);
        await app.ok(ADA, "GET", "/api/v1/docs/me");
        const privateBody = {
          grants: [
            { principal: person(ADA), level: "admin" },
            { principal: person(BOB), level: "view" },
          ],
        };
        const [status5, v] = await app.call(ADA, "PUT", "/api/v1/docs/spaces/~ada/access", privateBody);
        expect([status5, code(v)]).toEqual([CONFLICT, "docs_personal_space_private"]);
      });
    },
    TIMEOUT,
  );

  test(
    "a restriction covers the subtree keeps an admin and lifts again",
    async () => {
      await withApp(async (app) => {
        await app.ok(ADA, "POST", "/api/v1/docs/spaces", { key: "ENG", name: "Eng" });
        const p = await app.page(ADA, "ENG", "Payroll", null);
        const child = await app.page(ADA, "ENG", "Salaries", p);
        const uri = `/api/v1/docs/pages/${p}/access`;
        const open = await app.ok(CAROL, "GET", uri);
        expect([asBool(at(open, "restricted")), asStr(at(open, "inherits_from", "kind"))]).toEqual([false, "space"]);
        expect(asStr(at(open, "my_level"))).toBe("view");
        const body = {
          restricted: true,
          grants: [{ principal: person(BOB), level: "admin" }],
          if_match: at(open, "etag"),
        };
        const [status, shut, tag] = await app.send(ADA, ["PUT", uri], body, null);
        expect([status, JSON.stringify(shut)]).toEqual([OK, JSON.stringify(shut)]);
        expect(asStr(at(shut, "etag"))).toBe(tag);
        expect(asBool(at(shut, "restricted"))).toBe(true);
        expect(asStr(at(shut, "inherits_from", "kind"))).toBe("page");
        expect(at(shut, "inherits_from", "page", "id")).toEqual(p);
        expect([asStr(at(shut, "my_level")), asBool(at(shut, "can_manage"))]).toEqual(["admin", true]);
        expect(levels(shut)).toEqual([[person(BOB), "admin"]]);
        expect(levels({ grants: at(shut, "space_admins") })).toEqual([[person(ADA), "admin"]]);
        expect(await app.shares(BOB)).toBe(1);
        for (const page of [p, child]) {
          const [s] = await app.call(CAROL, "GET", `/api/v1/docs/pages/${page}`);
          expect([page, s]).toEqual([page, NOT_FOUND]);
        }
        const childAccess = await app.ok(BOB, "GET", `/api/v1/docs/pages/${child}/access`);
        expect(asBool(at(childAccess, "restricted"))).toBe(false);
        expect(at(childAccess, "inherits_from", "page", "id")).toEqual(p);
        await bobRefusals(app, uri);
        const stale = {
          restricted: true,
          grants: [{ principal: person(BOB), level: "admin" }],
          if_match: at(open, "etag"),
        };
        const [status2, v] = await app.call(BOB, "PUT", uri, stale);
        expect([status2, code(v)]).toEqual([CONFLICT, "docs_access_stale"]);
        const shouted = `Person:${BOB.toUpperCase()}`;
        const widenBody = {
          restricted: true,
          grants: [
            { principal: shouted, level: "admin" },
            { principal: person(CAROL), level: "view" },
          ],
        };
        const widened = await app.ok(BOB, "PUT", uri, widenBody);
        expect(asStr(at(widened, "my_level"))).toBe("admin");
        expect([await app.shares(CAROL), await app.shares(BOB)]).toEqual([1, 1]);
        await app.ok(CAROL, "GET", `/api/v1/docs/pages/${child}`);
        const ownRows = (await app.pool
          .unsafe("SELECT acl_id FROM omz.docs_pages WHERE id = $1", [p])
          .values()) as unknown as unknown[][];
        const ownAcl = String(ownRows[0]?.[0]);
        const lifted = await app.ok(ADA, "PUT", uri, { restricted: false });
        expect([asBool(at(lifted, "restricted")), asStr(at(lifted, "inherits_from", "kind"))]).toEqual([
          false,
          "space",
        ]);
        const goneRows = (await app.pool
          .unsafe(
            "SELECT (SELECT count(*) FROM omz.docs_acls WHERE id = $1), " +
              "(SELECT p.acl_id = s.acl_id FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id " +
              "WHERE p.id = $2)",
            [ownAcl, child],
          )
          .values()) as unknown as unknown[][];
        expect([Number(goneRows[0]?.[0]), goneRows[0]?.[1]]).toEqual([0, true]);
        const audits = await app.count(
          "SELECT count(*) FROM omz.audit_log WHERE action = 'docs.page_access_changed' AND target = $1",
          `page:${p}`,
        );
        expect(audits).toBe(3);
        const again = await app.ok(ADA, "PUT", uri, { restricted: false });
        expect(at(again, "etag")).toEqual(at(lifted, "etag"));
        await app.ok(ADA, "GET", "/api/v1/docs/me");
        const mine = await app.page(ADA, "~ada", "Diary", null);
        const privateBody = {
          restricted: true,
          grants: [
            { principal: person(ADA), level: "admin" },
            { principal: person(BOB), level: "view" },
          ],
        };
        const [status3, v3] = await app.call(ADA, "PUT", `/api/v1/docs/pages/${mine}/access`, privateBody);
        expect([status3, code(v3)]).toEqual([CONFLICT, "docs_personal_space_private"]);
      });
    },
    TIMEOUT,
  );

  test(
    "resolve finds visible pages and hides the rest alike",
    async () => {
      await withApp(async (app) => {
        await app.ok(ADA, "POST", "/api/v1/docs/spaces", { key: "ENG", name: "Eng" });
        const open = await app.page(ADA, "ENG", "Runbook", null);
        const hidden = await app.page(ADA, "ENG", "Secret", null);
        const body = { restricted: true, grants: [{ principal: person(ADA), level: "admin" }] };
        await app.ok(ADA, "PUT", `/api/v1/docs/pages/${hidden}/access`, body);
        for (const link of [
          `https://omz.example.org/docs/pages/${open}`,
          `/docs/d/${open}`,
          `/app/docs/ENG/${open}`,
          open,
        ]) {
          const found = await app.ok(CAROL, "GET", q(link));
          expect([link, at(found, "page", "id")]).toEqual([link, open]);
          expect(asStr(at(found, "page", "title"))).toBe("Runbook");
          expect(asStr(at(found, "page", "space_key"))).toBe("ENG");
          expect(at(found, "restricted")).toEqual(false);
        }
        for (const link of [
          `/docs/pages/${hidden}`,
          `/docs/pages/${randomUUIDv7()}`,
          "https://example.com/elsewhere",
        ]) {
          const none = await app.ok(CAROL, "GET", q(link));
          expect([link, none]).toEqual([link, { page: null, restricted: false }]);
        }
        const seen = await app.ok(ADA, "GET", q(`/docs/d/${hidden}`));
        expect(at(seen, "page", "id")).toEqual(hidden);
        const [status] = await app.call(ADA, "GET", "/api/v1/docs/resolve");
        expect(status).toBe(BAD_REQUEST);
        const [status2] = await app.call(ADA, "GET", q("a".repeat(8193)));
        expect(status2).toBe(BAD_REQUEST);
      });
    },
    TIMEOUT,
  );

  test(
    "a row lock held past the lock timeout is a retryable db busy",
    async () => {
      await withApp(async (app) => {
        await app.ok(ADA, "POST", "/api/v1/docs/spaces", { key: "ENG", name: "Eng" });
        const p = await app.page(ADA, "ENG", "Hot", null);
        const star = `/api/v1/docs/pages/${p}/star`;
        const holder = await app.pool.reserve();
        try {
          await holder.unsafe("BEGIN");
          await holder.unsafe("SELECT id FROM omz.docs_pages WHERE id = $1 FOR UPDATE", [p]);
          const [status, v] = await app.call(BOB, "PUT", star);
          expect([status, code(v), JSON.stringify(v)]).toEqual([SERVICE_UNAVAILABLE, "db_busy", JSON.stringify(v)]);
          await holder.unsafe("ROLLBACK");
        } finally {
          holder.release();
        }
        const starred = await app.ok(BOB, "PUT", star);
        expect(starred).not.toBeNull();
      });
    },
    TIMEOUT,
  );
});
