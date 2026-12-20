// End-to-end PostgreSQL tests of the docs HTTP API.
// They cover spaces, pages, moves, trash, templates, access, stars and recent pages.
// Each test walks one flow end to end.
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import {
  Actor,
  AppState,
  Config,
  Db,
  newId,
  OmzError,
  onError,
  setupAuthenticator,
  uuidFromU128,
  type Membership,
  type ModuleSpec,
  type OmzEnv,
  type Sql,
  type Tx,
} from "../../core/index.ts";
import { TempDb } from "../../core/testing.ts";
import { schemaVersion } from "../../lib/docmodel/index.ts";
import { spec as identitySpec } from "../identity/index.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { Level } from "./caller.ts";
import { newAcl } from "./db/grants.ts";
import { begin } from "./db/index.ts";
import { spec } from "./index.ts";
import { Below, down, fitsUnder, keySet, lockSpaces } from "./moves/lock.ts";
import { record } from "./recent.ts";

/** Each test creates a database, migrates it and walks a whole flow; some wait on 5 s lock timeouts. */
const TIMEOUT = 300_000; // ms

const ADA = uuidFromU128(0xa1n);
const BOB = uuidFromU128(0xb2n);
const CAROL = uuidFromU128(0xc3n);
const ROOT = uuidFromU128(0xd4n);
const ENG = uuidFromU128(0x100n);

const OK = 200;
const CREATED = 201;
const NO_CONTENT = 204;
const NOT_MODIFIED = 304;
const BAD_REQUEST = 400;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const METHOD_NOT_ALLOWED = 405;
const CONFLICT = 409;
const PAYLOAD_TOO_LARGE = 413;
const UNPROCESSABLE_ENTITY = 422;
const SERVICE_UNAVAILABLE = 503;

type Json = unknown;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Thrown inside a transaction callback to roll it back, as dropping or rolling back a sqlx transaction. */
const ROLLBACK = Symbol("rollback");

/** Runs `work` in a transaction that always rolls back. */
async function rolledBack(run: (work: () => never) => Promise<unknown>): Promise<void> {
  try {
    await run(() => {
      throw ROLLBACK;
    });
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
}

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

/** `value[..].as_array().unwrap()`. */
function arr(value: Json, ...path: (string | number)[]): Json[] {
  const found = at(value, ...path);
  if (!Array.isArray(found)) throw new Error(`not an array: ${JSON.stringify(value)}`);
  return found as Json[];
}

/** `value[..].as_str().unwrap()`. */
function str(value: Json, ...path: (string | number)[]): string {
  const found = at(value, ...path);
  if (typeof found !== "string") throw new Error(`not a string: ${JSON.stringify(value)}`);
  return found;
}

/** `serde_json::Value::to_string`. */
function text(value: Json): string {
  return JSON.stringify(value);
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
  return [identitySpec(), peopleSpec(), spec()];
}

async function membership(_state: AppState, _person: string): Promise<Membership> {
  return { email: "", groups: [] };
}

function actor(who: string): Actor {
  const roles = ["docs:read", "docs:write"];
  if (who === ROOT) {
    roles.push("admin");
  }
  return Actor.user({ id: who, email: "", roles });
}

/** The actor of each request the tests send, as the Rust tests put it in the request extensions. */
const actors = new WeakMap<Request, Actor>();

class App {
  constructor(
    readonly db: TestDb,
    readonly router: Hono<OmzEnv>,
    readonly pool: Sql,
    readonly state: AppState,
  ) {}

  async send(who: string, request: Request): Promise<Response> {
    actors.set(request, actor(who));
    return await this.router.request(request);
  }

  async raw(who: string, method: Method, uri: string, body?: Json): Promise<[number, Json, string]> {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    const response = await this.send(who, new Request(`http://localhost${uri}`, init));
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
    const [status, value] = await this.raw(who, method, uri, body);
    return [status, value];
  }

  async ok(who: string, method: Method, uri: string, body?: Json): Promise<Json> {
    const [status, value] = await this.call(who, method, uri, body);
    if (!isSuccess(status)) {
      throw new Error(`${method} ${uri}: ${status} ${text(value)}`);
    }
    return value;
  }

  async space(who: string, key: string, grants?: Json): Promise<Json> {
    const body: Record<string, Json> = { key, name: `Space ${key}` };
    if (grants !== undefined) {
      body.grants = grants;
    }
    return await this.ok(who, "POST", "/api/v1/docs/spaces", body);
  }

  async page(who: string, key: string, title: string, parent?: Json): Promise<string> {
    const body = {
      space_key: key,
      title,
      parent_id: parent ?? null,
      format: "markdown",
      content: `# ${title}\n\nbody of ${title}`,
    };
    return id(await this.ok(who, "POST", "/api/v1/docs/pages", body));
  }

  async spaceAcl(key: string): Promise<string> {
    return await scalar<string>(this.pool, "SELECT acl_id FROM omz.docs_spaces WHERE key = $1", [key]);
  }

  async restrict(page: string, grants: [string, Level][]): Promise<void> {
    // The Rust test runs `new_acl` on a plain pooled connection; a transaction leaves the same rows.
    const acl = (await this.pool.begin(
      async (tx) => await newAcl(tx as unknown as Tx, grants, null),
    )) as unknown as string;
    await this.ownAcl(page, acl);
  }

  async ownAcl(page: string, acl: string): Promise<void> {
    await this.pool.unsafe("UPDATE omz.docs_pages SET acl_id = $2, own_acl = true WHERE id = $1", [page, acl]);
  }

  async bulkChildren(key: string, parent: string, n: number): Promise<void> {
    const acl = await this.spaceAcl(key);
    await this.pool.unsafe(
      "INSERT INTO omz.docs_pages (space_id, parent_id, position, title, acl_id) " +
        "SELECT s.id, $2, 'b' || lpad(g::text, 4, '0'), 'P' || g, $3 " +
        "FROM omz.docs_spaces s, generate_series(1, $4) g WHERE s.key = $1",
      [key, parent, acl, n],
    );
  }

  async cached(who: string, uri: string, etag: string): Promise<number> {
    const request = new Request(`http://localhost${uri}`, {
      method: "GET",
      headers: { "if-none-match": etag },
    });
    return (await this.send(who, request)).status;
  }

  async close(): Promise<void> {
    await this.state.db().close();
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
    return new App(db, router, pool, state);
  } catch (error) {
    await db.close();
    throw error;
  }
}

/** Builds the app, runs `body` and always drops the database. */
async function withApp(body: (app: App) => Promise<void>): Promise<void> {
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

/** `sqlx::query_scalar(..).fetch_one`. */
async function scalar<T>(db: Sql | Tx, query: string, params: unknown[] = []): Promise<T> {
  const rows = (await db.unsafe(query, params as never).values()) as unknown as unknown[][];
  const row = rows[0];
  if (row === undefined) throw new Error(`no rows: ${query}`);
  return row[0] as T;
}

/** `sqlx::query_scalar(..).fetch_all`. */
async function scalars<T>(db: Sql | Tx, query: string, params: unknown[] = []): Promise<T[]> {
  const rows = (await db.unsafe(query, params as never).values()) as unknown as unknown[][];
  return rows.map((row) => row[0] as T);
}

/** `sqlx::query_as::<_, (A, B…)>(..).fetch_one`. */
async function tuple(db: Sql | Tx, query: string, params: unknown[] = []): Promise<unknown[]> {
  const rows = (await db.unsafe(query, params as never).values()) as unknown as unknown[][];
  const row = rows[0];
  if (row === undefined) throw new Error(`no rows: ${query}`);
  return [...row];
}

function id(v: Json): string {
  const found = at(v, "id");
  if (typeof found !== "string") throw new Error(`no id: ${text(v)}`);
  return found;
}

function code(v: Json): string {
  const found = at(v, "error", "code");
  return typeof found === "string" ? found : "";
}

function keysOf(list: Json): string[] {
  return arr(list, "items").flatMap((s) => {
    const key = at(s, "key");
    return typeof key === "string" ? [key] : [];
  });
}

function titles(list: Json): string[] {
  const out = arr(list, "items").flatMap((p) => {
    const title = at(p, "title");
    return typeof title === "string" ? [title] : [];
  });
  out.sort();
  return out;
}

function titlesNamed(list: Json): string[] {
  const out = arr(list, "items").flatMap((p) => {
    const name = at(p, "name");
    return typeof name === "string" ? [name] : [];
  });
  out.sort();
  return out;
}

function person(who: string): string {
  return `person:${who}`;
}

function topTitles(tree: Json): string[] {
  return arr(tree, "items")
    .filter((p) => at(p, "parent_id") === null)
    .flatMap((p) => {
      const title = at(p, "title");
      return typeof title === "string" ? [title] : [];
    });
}

function keys(list: Json): string[] {
  return keysOf(list);
}

function item(list: Json, title: string): Json {
  const found = arr(list, "items").find((i) => at(i, "title") === title);
  if (found === undefined) throw new Error(`no item ${title}: ${text(list)}`);
  return found;
}

/** `/api/v1/docs/pages/{p}/move`. */
function mv(p: string): string {
  return `/api/v1/docs/pages/${p}/move`;
}

/** `/api/v1/docs/pages/{p}`. */
function pageUrl(p: string): string {
  return `/api/v1/docs/pages/${p}`;
}

/** `/api/v1/docs/pages/{p}/star`. */
function starUrl(p: string): string {
  return `/api/v1/docs/pages/${p}/star`;
}

function isSuccess(status: number): boolean {
  return status >= 200 && status <= 299;
}

function isClientError(status: number): boolean {
  return status >= 400 && status <= 499;
}

describe("core pg tests", () => {
  test(
    "the first me makes one personal space that admins never see",
    async () => {
      await withApp(async (app) => {
        const me = await app.ok(ADA, "GET", "/api/v1/docs/me");
        const personal = str(me, "personal_space", "key");
        expect(personal).toBe("~ada");
        expect(at(me, "person", "id")).toEqual(ADA);
        expect(at(me, "counts", "starred")).toEqual(0);
        expect(at(me, "default_space_key")).toEqual("~ada");
        expect(at(me, "super_admin")).toEqual(false);
        expect(at(me, "limits", "max_copy_pages")).toEqual(500);
        expect(at(me, "schema_version")).toEqual(schemaVersion());
        const principals = arr(me, "principals");
        expect(principals).toContain(`person:${ADA}`);
        expect(principals).toContain(`department:${ENG}`);
        const root = await app.ok(ROOT, "GET", "/api/v1/docs/me");
        expect(at(root, "super_admin")).toEqual(true);
        expect(at(root, "personal_space", "key")).toEqual("~root");
        const again = await app.ok(ADA, "GET", "/api/v1/docs/me");
        expect(at(again, "personal_space")).toEqual(at(me, "personal_space"));
        const count = await scalar<number>(
          app.pool,
          "SELECT count(*) FROM omz.docs_spaces WHERE kind = 'personal' AND owner_id = $1",
          [ADA],
        );
        expect(count).toBe(1);
        const mine = await app.ok(ADA, "GET", "/api/v1/docs/spaces");
        expect(keysOf(mine)).toContain(personal);
        for (const who of [ROOT, BOB]) {
          const listed = await app.ok(who, "GET", "/api/v1/docs/spaces");
          expect(keysOf(listed), who).not.toContain(personal);
          const [status] = await app.call(who, "GET", "/api/v1/docs/spaces/~ada");
          expect(status, who).toBe(NOT_FOUND);
        }
        const [status, body] = await app.call(ADA, "DELETE", "/api/v1/docs/spaces/~ada?confirm=~ada");
        expect([status, code(body)]).toEqual([CONFLICT, "docs_personal_space_kept"]);
        const home = await app.page(ADA, "~ada", "Notes");
        const [status2] = await app.call(ROOT, "GET", `/api/v1/docs/pages/${home}`);
        expect(status2).toBe(NOT_FOUND);
      });
    },
    TIMEOUT,
  );

  test(
    "spaces are made changed deleted and restored",
    async () => {
      await withApp(async (app) => {
        const made = await app.space(ADA, "ENG");
        expect(at(made, "kind")).toEqual("team");
        expect(typeof at(made, "home_page_id")).toBe("string");
        let [status, body] = await app.call(ADA, "POST", "/api/v1/docs/spaces", { key: "ENG", name: "Again" });
        expect([status, code(body)]).toEqual([BAD_REQUEST, "docs_space_key_taken"]);
        expect(at(body, "error", "fields")).toEqual({ key: "Another space uses this key" });
        [status, body] = await app.call(ADA, "POST", "/api/v1/docs/spaces", { key: "no way", name: "Bad" });
        expect([status, code(body)]).toEqual([BAD_REQUEST, "docs_space_key_invalid"]);
        expect(typeof at(body, "error", "fields", "key")).toBe("string");
        const [got, , etag] = await app.raw(BOB, "GET", "/api/v1/docs/spaces/ENG");
        expect(got).toBe(OK);
        expect(etag).not.toBe("");
        expect(await app.cached(BOB, "/api/v1/docs/spaces/ENG", etag)).toBe(NOT_MODIFIED);
        const rename = { name: "Engineering" };
        [status] = await app.call(BOB, "PATCH", "/api/v1/docs/spaces/ENG", rename);
        expect(status).toBe(FORBIDDEN);
        const renamed = await app.ok(ADA, "PATCH", "/api/v1/docs/spaces/ENG", rename);
        expect(at(renamed, "name")).toEqual("Engineering");
        [status] = await app.call(CAROL, "PATCH", "/api/v1/docs/spaces/ENG", { home_page_id: newId() });
        expect(status).toBe(FORBIDDEN);
        [status, body] = await app.call(ADA, "PATCH", "/api/v1/docs/spaces/ENG", { home_page_id: newId() });
        expect([status, code(body)]).toEqual([UNPROCESSABLE_ENTITY, "docs_home_page_invalid"]);
        [status, body] = await app.call(ADA, "DELETE", "/api/v1/docs/spaces/ENG");
        expect([status, code(body)]).toEqual([BAD_REQUEST, "docs_confirm_required"]);
        await app.ok(ADA, "DELETE", "/api/v1/docs/spaces/ENG?confirm=ENG");
        [status] = await app.call(ADA, "GET", "/api/v1/docs/spaces/ENG");
        expect(status).toBe(NOT_FOUND);
        [status] = await app.call(ADA, "POST", "/api/v1/docs/spaces/ENG/restore");
        expect(status).toBe(FORBIDDEN);
        await app.ok(ROOT, "POST", "/api/v1/docs/spaces/ENG/restore");
        const listed = await app.ok(CAROL, "GET", "/api/v1/docs/spaces");
        expect(keysOf(listed)).toContain("ENG");
      });
    },
    TIMEOUT,
  );

  test(
    "pages are written read listed and moved",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const a = await app.page(ADA, "ENG", "Alpha");
        const parent = a;
        const b = await app.page(ADA, "ENG", "Beta", parent);
        const c = await app.page(BOB, "ENG", "Gamma", b);
        let [status, body] = await app.call(CAROL, "POST", "/api/v1/docs/pages", {
          space_key: "ENG",
          title: "Nope",
        });
        expect(status).toBe(FORBIDDEN);
        const md = await app.ok(CAROL, "GET", `/api/v1/docs/pages/${a}?format=markdown`);
        expect(str(md, "content").includes("body of Alpha"), text(md)).toBe(true);
        expect(at(md, "space", "key")).toEqual("ENG");
        const jsonPage = await app.ok(ADA, "GET", `/api/v1/docs/pages/${c}`);
        expect(at(jsonPage, "content", "type")).toEqual("doc");
        expect(arr(jsonPage, "ancestors").length).toBe(2);
        const patched = await app.ok(ADA, "PATCH", `/api/v1/docs/pages/${a}`, { title: "Alpha 2" });
        expect(at(patched, "title")).toEqual("Alpha 2");
        [status] = await app.call(CAROL, "PATCH", `/api/v1/docs/pages/${a}`, { title: "x" });
        expect(status).toBe(FORBIDDEN);
        [status, body] = await app.call(ADA, "PUT", `/api/v1/docs/pages/${a}`, {});
        expect([status, code(body)]).toEqual([METHOD_NOT_ALLOWED, "docs_method_moved"]);
        const tree = await app.ok(CAROL, "GET", "/api/v1/docs/spaces/ENG/tree");
        expect(at(tree, "next_cursor")).toBeNull();
        expect(at(tree, "truncated")).toEqual(false);
        expect(titles(tree)).toEqual(["Alpha 2", "Beta", "Gamma", "Overview"]);
        const kids = await app.ok(ADA, "GET", `/api/v1/docs/pages/${a}/children`);
        expect(titles(kids)).toEqual(["Beta"]);
        const up = await app.ok(ADA, "GET", `/api/v1/docs/pages/${c}/ancestors`);
        expect(titles(up)).toEqual(["Alpha 2", "Beta"]);
        const under = await app.ok(ADA, "GET", `/api/v1/docs/pages/${a}/descendants?depth=2`);
        expect(text(under).split("Gamma").length - 1, text(under)).toBe(1);
        const moved = await app.ok(ADA, "POST", `/api/v1/docs/pages/${b}/move`, { parent_id: null });
        expect(at(moved, "parent_id")).toBeNull();
        expect(at(moved, "access_pinned")).toEqual(false);
        [status, body] = await app.call(ADA, "POST", `/api/v1/docs/pages/${b}/move`, { parent_id: c });
        expect([status, code(body)]).toEqual([CONFLICT, "docs_move_cycle"]);
        const after = await app.ok(ADA, "GET", "/api/v1/docs/spaces/ENG/tree");
        expect(at(after, "tree_rev")).not.toEqual(at(tree, "tree_rev"));
      });
    },
    TIMEOUT,
  );

  test(
    "copies take their subtree and refuse to widen without admin",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        await app.space(ADA, "SEC", [
          { principal: `person:${ADA}`, level: "admin" },
          { principal: `person:${BOB}`, level: "edit" },
        ]);
        const a = await app.page(ADA, "ENG", "Alpha");
        await app.page(ADA, "ENG", "Beta", a);
        const copied = await app.ok(ADA, "POST", `/api/v1/docs/pages/${a}/copy`, { include_children: true });
        expect(at(copied, "title")).toEqual("Copy of Alpha");
        expect(at(copied, "child_count")).toEqual(1);
        const secret = await app.page(ADA, "SEC", "Secret");
        const uri = `/api/v1/docs/pages/${secret}/copy`;
        let [status, body] = await app.call(BOB, "POST", uri, { space_key: "ENG" });
        expect([status, code(body)]).toEqual([CONFLICT, "docs_copy_widens"]);
        [status, body] = await app.call(BOB, "POST", uri, { space_key: "ENG", dry_run: true });
        expect([status, body]).toEqual([OK, { widens: true }]);
        [status] = await app.call(BOB, "POST", uri, { space_key: "ENG", widen: true });
        expect(status).toBe(FORBIDDEN);
        [status, body] = await app.call(ADA, "POST", uri, { space_key: "ENG", widen: true, title: "Declassified" });
        expect(status, text(body)).toBe(CREATED);
        expect(at(body, "space_key")).toEqual("ENG");
        const narrow = await app.ok(BOB, "POST", `/api/v1/docs/pages/${a}/copy`, {
          space_key: "SEC",
          parent_id: null,
        });
        expect(at(narrow, "space_key")).toEqual("SEC");
      });
    },
    TIMEOUT,
  );

  test(
    "trash restores and purges and purged ids stay retired",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const a = await app.page(ADA, "ENG", "Alpha");
        const page = `/api/v1/docs/pages/${a}`;
        await app.ok(BOB, "DELETE", page);
        let [status, body] = await app.call(ADA, "GET", page);
        expect(status).toBe(NOT_FOUND);
        [status, body] = await app.call(ADA, "GET", "/api/v1/docs/trash");
        expect([status, code(body)]).toEqual([BAD_REQUEST, "docs_space_required"]);
        const trash = await app.ok(ADA, "GET", "/api/v1/docs/trash?space=ENG");
        expect(titles(trash)).toEqual(["Alpha"]);
        [status, body] = await app.call(ADA, "DELETE", `/api/v1/docs/pages/${newId()}/forever`);
        expect(isClientError(status), `${status} ${text(body)}`).toBe(true);
        await app.ok(ADA, "POST", `${page}/restore`);
        await app.ok(ADA, "GET", page);
        [status, body] = await app.call(ADA, "DELETE", `${page}/forever`);
        expect([status, code(body)]).toEqual([CONFLICT, "docs_not_trashed"]);
        await app.ok(ADA, "DELETE", page);
        [status] = await app.call(BOB, "DELETE", `${page}/forever`);
        expect(status).toBe(FORBIDDEN);
        [status] = await app.call(ADA, "DELETE", `${page}/forever`);
        expect(status).toBe(NO_CONTENT);
        [status, body] = await app.call(ADA, "POST", "/api/v1/docs/pages", {
          id: a,
          space_key: "ENG",
          title: "Again",
        });
        expect([status, code(body)]).toEqual([CONFLICT, "docs_id_retired"]);
        [status] = await app.call(ADA, "POST", `${page}/restore`);
        expect(status).toBe(NOT_FOUND);
      });
    },
    TIMEOUT,
  );

  test(
    "templates are written by admins and make pages",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const made = await app.ok(ADA, "POST", "/api/v1/docs/templates", {
          space_key: "ENG",
          name: "Runbook",
          markdown: "# Steps",
        });
        const t = id(made);
        expect(at(made, "space", "key")).toEqual("ENG");
        let [status] = await app.call(BOB, "POST", "/api/v1/docs/templates", { name: "Global", markdown: "x" });
        expect(status).toBe(FORBIDDEN);
        await app.ok(ROOT, "POST", "/api/v1/docs/templates", { name: "Global", markdown: "x" });
        const globals = await app.ok(CAROL, "GET", "/api/v1/docs/templates");
        expect(titlesNamed(globals)).toEqual(["Global"]);
        const both = await app.ok(CAROL, "GET", "/api/v1/docs/templates?space=ENG");
        expect(titlesNamed(both)).toEqual(["Global", "Runbook"]);
        const read = await app.ok(BOB, "GET", `/api/v1/docs/templates/${t}`);
        expect(at(read, "content", "type")).toEqual("doc");
        const used = await app.ok(BOB, "POST", `/api/v1/docs/templates/${t}/use`, { space_key: "ENG" });
        expect(at(used, "title")).toEqual("Runbook");
        const page = await app.ok(BOB, "GET", `/api/v1/docs/pages/${id(used)}?format=markdown`);
        expect(str(page, "content").includes("Steps")).toBe(true);
        [status] = await app.call(BOB, "PATCH", `/api/v1/docs/templates/${t}`, { name: "Mine" });
        expect(status).toBe(FORBIDDEN);
        const renamed = await app.ok(ADA, "PATCH", `/api/v1/docs/templates/${t}`, { name: "Runbook 2", icon: "" });
        expect(at(renamed, "name")).toEqual("Runbook 2");
        [status] = await app.call(ADA, "DELETE", `/api/v1/docs/templates/${t}`);
        expect(status).toBe(NO_CONTENT);
        [status] = await app.call(ADA, "GET", `/api/v1/docs/templates/${t}`);
        expect(status).toBe(NOT_FOUND);
      });
    },
    TIMEOUT,
  );

  test(
    "deleting a person keeps what they wrote with no author",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const page = await app.page(BOB, "ENG", "Written by Bob");
        const star = `/api/v1/docs/pages/${page}/star`;
        await app.ok(BOB, "PUT", star);
        const comment = newId();
        await app.pool.unsafe(
          "INSERT INTO omz.docs_comments (id, page_id, thread_id, kind, body_json, author_id) " +
            "VALUES ($1, $2, $1, 'page', '{}'::jsonb, $3)",
          [comment, page, BOB],
        );
        await app.pool.unsafe("DELETE FROM omz.people WHERE id = $1", [BOB]);
        const author = await scalar<string | null>(
          app.pool,
          "SELECT author_id FROM omz.docs_comments WHERE id = $1",
          [comment],
        );
        expect(author).toBeNull();
        const creator = await scalar<string | null>(
          app.pool,
          "SELECT created_by FROM omz.docs_pages WHERE id = $1",
          [page],
        );
        expect(creator).toBeNull();
        const stars = await scalar<number>(
          app.pool,
          "SELECT count(*) FROM omz.docs_stars WHERE person_id = $1",
          [BOB],
        );
        expect(stars).toBe(0);
        const read = await app.ok(ADA, "GET", `/api/v1/docs/pages/${page}`);
        expect(at(read, "title")).toEqual("Written by Bob");
      });
    },
    TIMEOUT,
  );

  test(
    "stars and visits are per person",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const a = await app.page(ADA, "ENG", "Alpha");
        const star = `/api/v1/docs/pages/${a}/star`;
        await app.ok(BOB, "PUT", star);
        await app.ok(BOB, "PUT", star);
        await app.ok(BOB, "PUT", "/api/v1/docs/spaces/ENG/star");
        const starred = await app.ok(BOB, "GET", "/api/v1/docs/starred");
        expect(arr(starred, "items").length, text(starred)).toBe(2);
        const me = await app.ok(BOB, "GET", "/api/v1/docs/me");
        expect(at(me, "counts", "starred")).toEqual(2);
        const none = await app.ok(CAROL, "GET", "/api/v1/docs/starred");
        expect(at(none, "items")).toEqual([]);
        await app.ok(BOB, "DELETE", star);
        await app.ok(BOB, "DELETE", "/api/v1/docs/spaces/ENG/star");
        const empty = await app.ok(BOB, "GET", "/api/v1/docs/starred");
        expect(at(empty, "items")).toEqual([]);
        await app.ok(CAROL, "GET", `/api/v1/docs/pages/${a}`);
        const recent = await app.ok(CAROL, "GET", "/api/v1/docs/recent");
        expect(titles(recent)).toEqual(["Alpha"]);
        const edited = await app.ok(CAROL, "GET", "/api/v1/docs/recent?edited=true");
        expect(at(edited, "items")).toEqual([]);
        const theirs = await app.ok(BOB, "GET", "/api/v1/docs/recent");
        expect(at(theirs, "items")).toEqual([]);
        await app.ok(BOB, "GET", `/api/v1/docs/pages/${a}?visit=false`);
        const quiet = await app.ok(BOB, "GET", "/api/v1/docs/recent");
        expect(at(quiet, "items")).toEqual([]);
      });
    },
    TIMEOUT,
  );

  test(
    "a copy lands beside its source and keeps to the title and size limits",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const a = await app.page(ADA, "ENG", "Alpha");
        await app.page(ADA, "ENG", "Beta");
        const uri = `/api/v1/docs/pages/${a}/copy`;
        await app.ok(ADA, "POST", uri, {});
        const tree = await app.ok(ADA, "GET", "/api/v1/docs/spaces/ENG/tree");
        expect(topTitles(tree)).toEqual(["Overview", "Alpha", "Copy of Alpha", "Beta"]);
        let [status, body] = await app.call(ADA, "POST", uri, { title: "t".repeat(501) });
        expect([status, code(body)]).toEqual([BAD_REQUEST, "docs_text_too_long"]);
        const long = await app.ok(ADA, "POST", uri, { title: "t".repeat(500) });
        expect(Buffer.byteLength(str(long, "title"))).toBe(500);
        await app.bulkChildren("ENG", a, 500);
        [status, body] = await app.call(ADA, "POST", uri, { include_children: true });
        expect([status, code(body)]).toEqual([PAYLOAD_TOO_LARGE, "docs_too_large"]);
        const b = await app.page(ADA, "ENG", "Gamma");
        await app.bulkChildren("ENG", b, 499);
        const copied = await app.ok(ADA, "POST", `/api/v1/docs/pages/${b}/copy`, { include_children: true });
        expect(at(copied, "child_count")).toEqual(499);
      });
    },
    TIMEOUT,
  );

  test(
    "a copy under a hidden parent goes to the top",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const p = await app.page(ADA, "ENG", "Private");
        const c = await app.page(ADA, "ENG", "Open", p);
        const open = await app.spaceAcl("ENG");
        await app.restrict(p, [[person(ADA), Level.Admin]]);
        await app.ownAcl(c, open);
        const copied = await app.ok(BOB, "POST", `/api/v1/docs/pages/${c}/copy`, {});
        expect(at(copied, "parent_id")).toBeNull();
        const tree = await app.ok(BOB, "GET", "/api/v1/docs/spaces/ENG/tree");
        expect(topTitles(tree).at(-1)).toBe("Copy of Open");
      });
    },
    TIMEOUT,
  );

  test(
    "widening a copy needs admin on every page that widens",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        await app.space(ADA, "SEC", [
          { principal: person(ADA), level: "admin" },
          { principal: person(BOB), level: "edit" },
        ]);
        const mine = await app.page(ADA, "SEC", "Mine");
        await app.restrict(mine, [[person(BOB), Level.Admin]]);
        const widen = { space_key: "ENG", widen: true };
        let [status, body] = await app.call(BOB, "POST", `/api/v1/docs/pages/${mine}/copy`, widen);
        expect(status, text(body)).toBe(CREATED);
        const root = await app.page(ADA, "SEC", "Root");
        await app.restrict(root, [
          ["everyone", Level.View],
          [person(BOB), Level.Edit],
        ]);
        const child = await app.page(ADA, "SEC", "Child", root);
        await app.restrict(child, [[person(BOB), Level.Admin]]);
        const all = { space_key: "ENG", widen: true, include_children: true };
        [status] = await app.call(BOB, "POST", `/api/v1/docs/pages/${root}/copy`, all);
        expect(status).toBe(FORBIDDEN);
        const plain = await app.page(ADA, "SEC", "Plain");
        [status] = await app.call(BOB, "POST", `/api/v1/docs/pages/${plain}/copy`, widen);
        expect(status).toBe(FORBIDDEN);
      });
    },
    TIMEOUT,
  );

  test(
    "space admins count as readers on both sides of a copy",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        await app.space(ADA, "SEC", [{ principal: person(ADA), level: "admin" }]);
        const source = await app.page(ADA, "SEC", "Source");
        await app.restrict(source, [[person(BOB), Level.Admin]]);
        const target = await app.page(ADA, "ENG", "Target");
        await app.restrict(target, [
          [person(ADA), Level.View],
          [person(BOB), Level.Edit],
        ]);
        const uri = `/api/v1/docs/pages/${source}/copy`;
        const dry = { space_key: "ENG", parent_id: target, dry_run: true };
        const [status, body] = await app.call(BOB, "POST", uri, dry);
        expect([status, body]).toEqual([OK, { widens: false }]);
        const made = await app.ok(BOB, "POST", uri, { space_key: "ENG", parent_id: target });
        expect(at(made, "parent_id")).toEqual(target);
      });
    },
    TIMEOUT,
  );

  test(
    "copies bring attachments and labels unless asked not to",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const a = await app.page(ADA, "ENG", "Alpha");
        await app.pool.unsafe(
          "WITH f AS (INSERT INTO omz.docs_files (sha256, size_bytes, content_type, store) " +
            "VALUES (sha256('x'), 1, 'text/plain', 'pg') RETURNING id), " +
            "l AS (INSERT INTO omz.docs_labels (name) VALUES ('ops') RETURNING id), " +
            "pa AS (INSERT INTO omz.docs_page_attachments (page_id, blob_id, filename, size_bytes) " +
            "SELECT $1, id, 'x.txt', 1 FROM f) " +
            "INSERT INTO omz.docs_page_labels (page_id, label_id) SELECT $1, id FROM l",
          [a],
        );
        const uri = `/api/v1/docs/pages/${a}/copy`;
        const full = id(await app.ok(ADA, "POST", uri, {}));
        const bare = id(await app.ok(ADA, "POST", uri, { include_attachments: false, include_labels: false }));
        for (const [page, want] of [
          [full, 1],
          [bare, 0],
        ] as const) {
          const counts = await tuple(
            app.pool,
            "SELECT (SELECT count(*) FROM omz.docs_page_attachments WHERE page_id = $1), " +
              "(SELECT count(*) FROM omz.docs_page_labels WHERE page_id = $1)",
            [page],
          );
          expect(counts, page).toEqual([want, want]);
        }
        const audits = await scalars<Json>(
          app.pool,
          "SELECT data FROM omz.audit_log WHERE action = 'docs.page_copied' ORDER BY id",
        );
        const counts = audits.map((d) => [at(d, "pages"), at(d, "attachments"), at(d, "labels")]);
        expect(counts).toEqual([
          [1, 1, 1],
          [1, 0, 0],
        ]);
      });
    },
    TIMEOUT,
  );

  test(
    "tree writes wait five seconds for the space lock then answer busy",
    async () => {
      await withApp(async (app) => {
        const space = id(await app.space(ADA, "ENG"));
        const a = await app.page(ADA, "ENG", "Alpha");
        await rolledBack((rollback) =>
          begin(app.state, async (tx) => {
            await lockSpaces(tx, [space]);
            const settings = await tuple(
              tx,
              "SELECT current_setting('statement_timeout'), current_setting('lock_timeout')",
            );
            expect(settings).toEqual(["5s", "5s"]);
            const started = performance.now();
            const [status, body] = await app.call(ADA, "POST", `/api/v1/docs/pages/${a}/move`, {
              parent_id: null,
            });
            expect([status, code(body)]).toEqual([SERVICE_UNAVAILABLE, "docs_tree_busy"]);
            const elapsed = performance.now() - started;
            expect(elapsed >= 4_000, `${elapsed}ms`).toBe(true);
            return rollback();
          }),
        );
        await app.ok(ADA, "POST", `/api/v1/docs/pages/${a}/move`, { parent_id: null });
      });
    },
    TIMEOUT,
  );

  test(
    "a slot with no room renumbers up to five thousand siblings",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const parent = await app.page(ADA, "ENG", "Parent");
        const m = await app.page(ADA, "ENG", "Mover");
        await app.bulkChildren("ENG", parent, 5_000);
        const pair = await scalars<string>(
          app.pool,
          "UPDATE omz.docs_pages SET position = 'b0001' WHERE parent_id = $1 AND title IN ('P1', 'P2') " +
            "RETURNING id",
          [parent],
        );
        const first = await scalar<string>(
          app.pool,
          "SELECT id FROM omz.docs_pages WHERE parent_id = $1 AND title = 'P1'",
          [parent],
        );
        expect(pair.length).toBe(2);
        const uri = `/api/v1/docs/pages/${m}/move`;
        const body = { parent_id: parent, after_id: first };
        let [status, out] = await app.call(ADA, "POST", uri, body);
        expect(status, text(out)).toBe(OK);
        const order = await scalars<string>(
          app.pool,
          "SELECT title FROM omz.docs_pages WHERE parent_id = $1 ORDER BY position LIMIT 3",
          [parent],
        );
        expect(order[0]).toBe("P1");
        expect(order[1]).toBe("Mover");
        const distinct = await scalar<number>(
          app.pool,
          "SELECT count(DISTINCT position) FROM omz.docs_pages WHERE parent_id = $1",
          [parent],
        );
        expect(distinct).toBe(5_001);
        const n = await app.page(ADA, "ENG", "Next");
        await app.pool.unsafe(
          "UPDATE omz.docs_pages SET position = 'b0001' WHERE parent_id = $1 AND title IN ('P1', 'P2')",
          [parent],
        );
        [status, out] = await app.call(ADA, "POST", `/api/v1/docs/pages/${n}/move`, body);
        expect([status, code(out)]).toEqual([CONFLICT, "docs_position_unavailable"]);
      });
    },
    TIMEOUT,
  );

  test(
    "moves place pages between siblings and pin access that would widen",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        await app.space(ADA, "SEC", [{ principal: person(ADA), level: "admin" }]);
        const a = await app.page(ADA, "ENG", "A");
        const b = await app.page(ADA, "ENG", "B");
        const c = await app.page(ADA, "ENG", "C");
        await app.ok(ADA, "POST", mv(c), { before_id: a });
        await app.ok(ADA, "POST", mv(a), { after_id: c });
        let tree = await app.ok(ADA, "GET", "/api/v1/docs/spaces/ENG/tree");
        expect(topTitles(tree)).toEqual(["Overview", "C", "A", "B"]);
        await app.ok(ADA, "POST", mv(b), { before_id: c });
        tree = await app.ok(ADA, "GET", "/api/v1/docs/spaces/ENG/tree");
        expect(topTitles(tree)).toEqual(["Overview", "B", "C", "A"]);
        const other = await app.page(ADA, "SEC", "Other");
        let [status, body] = await app.call(ADA, "POST", mv(a), { after_id: other });
        expect([status, code(body)]).toEqual([BAD_REQUEST, "docs_not_a_sibling"]);
        [status, body] = await app.call(ADA, "POST", mv(a), { parent_id: other });
        expect([status, code(body)]).toEqual([BAD_REQUEST, "docs_parent_elsewhere"]);
        [status] = await app.call(CAROL, "POST", mv(a), { before_id: b });
        expect(status).toBe(FORBIDDEN);
        const secret = await app.page(ADA, "SEC", "Secret");
        const pinned = await app.ok(ADA, "POST", mv(secret), { space_key: "ENG" });
        expect(at(pinned, "access_pinned")).toEqual(true);
        [status] = await app.call(BOB, "GET", `/api/v1/docs/pages/${secret}`);
        expect(status).toBe(NOT_FOUND);
        const open = await app.page(ADA, "SEC", "Open");
        await app.page(ADA, "SEC", "Open child", open);
        const opened = await app.ok(ADA, "POST", mv(open), { space_key: "ENG", inherit: true });
        expect(at(opened, "access_pinned")).toEqual(false);
        const eng = await app.ok(ADA, "GET", "/api/v1/docs/spaces/ENG/tree");
        expect(text(eng).includes("Open child"), text(eng)).toBe(true);
        const sec = await app.ok(ADA, "GET", "/api/v1/docs/spaces/SEC/tree");
        expect(text(sec).includes("Open child"), text(sec)).toBe(false);
        await app.space(BOB, "BOBS");
        const bobs = await app.page(BOB, "BOBS", "Bob's");
        const toEng = { space_key: "ENG", inherit: true };
        [status, body] = await app.call(BOB, "POST", mv(bobs), toEng);
        expect([status, code(body)]).toEqual([CONFLICT, "docs_access_lockout"]);
        [status] = await app.call(ADA, "POST", mv(bobs), { inherit: true });
        expect(status).toBe(FORBIDDEN);
        const kept = await app.ok(BOB, "POST", mv(bobs), { space_key: "ENG" });
        expect(at(kept, "access_pinned")).toEqual(true);
        [status] = await app.call(BOB, "GET", `/api/v1/docs/pages/${open}`);
        expect(status).toBe(OK);
      });
    },
    TIMEOUT,
  );

  test(
    "space lists filter page and show spaces seen through one page",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ALP");
        await app.space(ADA, "BET");
        await app.space(ADA, "SEC", [{ principal: person(ADA), level: "admin" }]);
        const shared = await app.page(ADA, "SEC", "Shared");
        await app.page(ADA, "SEC", "Hidden");
        await app.restrict(shared, [
          [person(ADA), Level.Admin],
          [person(BOB), Level.View],
        ]);
        await app.ok(ADA, "PATCH", "/api/v1/docs/spaces/BET", { archived: true });
        await app.ok(ADA, "PUT", "/api/v1/docs/spaces/ALP/star");
        const list = async (who: string, q: string) => await app.ok(who, "GET", `/api/v1/docs/spaces${q}`);
        expect(keys(await list(ADA, ""))).toEqual(["SEC", "ALP"]);
        expect(keys(await list(ADA, "?include_archived=true"))).toEqual(["SEC", "BET", "ALP"]);
        expect(keys(await list(ADA, "?q=space%20a"))).toEqual(["ALP"]);
        expect(keys(await list(ADA, "?q=se"))).toEqual(["SEC"]);
        expect(keys(await list(ADA, "?starred=true"))).toEqual(["ALP"]);
        expect(keys(await list(ADA, "?kind=team&include_archived=true"))).toEqual(["SEC", "BET", "ALP"]);
        const first = await list(ADA, "?limit=1");
        expect(keys(first)).toEqual(["SEC"]);
        const cursor = str(first, "next_cursor");
        const second = await list(ADA, `?limit=1&cursor=${cursor}`);
        expect(keys(second)).toEqual(["ALP"]);
        expect(at(second, "next_cursor")).toBeNull();
        const bob = await list(BOB, "");
        expect(keys(bob)).toEqual(["SEC", "ALP"]);
        const sec = at(bob, "items", 0);
        expect([at(sec, "partial"), at(sec, "my_level")]).toEqual([true, null]);
        expect(at(sec, "page_count")).toEqual(1);
        const alp = at(bob, "items", 1);
        expect([at(alp, "partial"), at(alp, "my_level")]).toEqual([false, "edit"]);
        expect(at(alp, "starred")).toEqual(false);
        const [status] = await app.call(CAROL, "GET", "/api/v1/docs/spaces/SEC");
        expect(status).toBe(NOT_FOUND);
        await app.ok(ADA, "GET", "/api/v1/docs/me");
        expect(keys(await list(ADA, "?kind=personal"))).toEqual(["~ada"]);
      });
    },
    TIMEOUT,
  );

  test(
    "trash groups come back together and land on top when their parent is gone",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const p = await app.page(ADA, "ENG", "Parent");
        const c = await app.page(ADA, "ENG", "Child", p);
        const g = await app.page(ADA, "ENG", "Grandchild", c);
        const other = await app.page(ADA, "ENG", "Other", p);
        const one = await app.ok(ADA, "DELETE", pageUrl(other));
        expect(at(one, "trashed")).toEqual(1);
        const group = await app.ok(ADA, "DELETE", pageUrl(p));
        expect(at(group, "trashed")).toEqual(3);
        let trash = await app.ok(ADA, "GET", "/api/v1/docs/trash?space=ENG");
        const groups = arr(trash, "items").map((i) => [at(i, "title"), at(i, "descendants")]);
        expect(groups).toEqual([
          ["Parent", 2],
          ["Other", 0],
        ]);
        expect(at(trash, "items", 0, "deleted_by", "id")).toEqual(ADA);
        const all = await app.ok(ROOT, "GET", "/api/v1/docs/trash");
        expect(titles(all)).toEqual(["Other", "Parent"]);
        const [status] = await app.call(CAROL, "POST", `${pageUrl(p)}/restore`);
        expect(status).toBe(FORBIDDEN);
        const landed = await app.ok(ADA, "POST", `${pageUrl(other)}/restore`);
        expect(at(landed, "parent_id")).toBeNull();
        const tree = await app.ok(ADA, "GET", "/api/v1/docs/spaces/ENG/tree");
        expect(topTitles(tree)).toEqual(["Overview", "Other"]);
        await app.ok(ADA, "POST", `${pageUrl(p)}/restore`);
        await app.ok(ADA, "GET", pageUrl(g));
        await app.ok(ADA, "DELETE", pageUrl(c));
        const back = await app.ok(ADA, "POST", `${pageUrl(c)}/restore`);
        expect(at(back, "parent_id")).toEqual(p);
        trash = await app.ok(ADA, "GET", "/api/v1/docs/trash?space=ENG");
        expect(at(trash, "items")).toEqual([]);
      });
    },
    TIMEOUT,
  );

  test(
    "templates check their fields filter by category and refuse to widen a page",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        await app.space(BOB, "OPS");
        const tpl = "/api/v1/docs/templates";
        const create = async (body: Json) => await app.call(ADA, "POST", tpl, body);
        for (const bad of [
          { space_key: "ENG", name: " " },
          { space_key: "ENG", name: "n".repeat(201) },
          { space_key: "ENG", name: "ok", category: "c".repeat(65) },
          { space_key: "ENG", name: "ok", description: "d".repeat(2001) },
          { space_key: "ENG", name: "ok", icon: "i".repeat(65) },
          { space_key: "ENG", name: "ok", markdown: "x", content: { type: "doc" } },
        ]) {
          const [status, body] = await create(bad);
          expect([status, code(body)], text(bad)).toEqual([BAD_REQUEST, "docs_template_invalid"]);
        }
        let [status, body] = await create({
          space_key: "ENG",
          name: "n".repeat(200),
          category: "c".repeat(64),
          description: "d".repeat(2000),
          icon: "i".repeat(64),
        });
        expect(status).toBe(CREATED);
        [status] = await create({ space_key: "ENG", name: "Retro", category: "meetings" });
        expect(status).toBe(CREATED);
        const meetings = await app.ok(ADA, "GET", `${tpl}?space=ENG&category=meetings`);
        expect(titlesNamed(meetings)).toEqual(["Retro"]);
        const paged = await app.ok(ADA, "GET", `${tpl}?space=ENG&limit=1`);
        expect(arr(paged, "items").length).toBe(1);
        expect(typeof at(paged, "next_cursor")).toBe("string");
        const secret = await app.page(ADA, "ENG", "Secret");
        await app.restrict(secret, [
          [person(ADA), Level.Admin],
          [person(BOB), Level.Edit],
        ]);
        const from: Record<string, Json> = { space_key: "ENG", name: "From page", from_page_id: secret };
        [status, body] = await create({ space_key: "ENG", name: "Dry", from_page_id: secret, dry_run: true });
        expect([status, body]).toEqual([OK, { widens: true }]);
        [status, body] = await create(from);
        expect([status, code(body)]).toEqual([CONFLICT, "docs_template_widens"]);
        const widen = { ...from };
        widen.widen = true;
        const [madeStatus, made] = await create(widen);
        expect(madeStatus).toBe(CREATED);
        const read = await app.ok(ADA, "GET", `${tpl}/${id(made)}`);
        expect(text(at(read, "content")).includes("body of Secret"), text(read)).toBe(true);
        const open = await app.page(ADA, "ENG", "Open");
        [status] = await create({ space_key: "ENG", name: "Open", from_page_id: open });
        expect(status).toBe(CREATED);
        [status] = await app.call(BOB, "POST", `${tpl}/${id(made)}/use`, { space_key: "OPS" });
        expect(status).toBe(FORBIDDEN);
        const used = await app.ok(ADA, "POST", `${tpl}/${id(made)}/use`, { space_key: "OPS", title: "Mine" });
        expect(at(used, "title")).toEqual("Mine");
      });
    },
    TIMEOUT,
  );

  test(
    "page patches check each field and owner changes need admin",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const a = await app.page(ADA, "ENG", "Alpha");
        const url = `/api/v1/docs/pages/${a}`;
        for (const [bad, want] of [
          [{ width: "huge" }, "docs_width_invalid"],
          [{ status: "gone" }, "docs_status_invalid"],
          [{ title: "t".repeat(501) }, "docs_text_too_long"],
          [{ icon: "i".repeat(65) }, "docs_text_too_long"],
          [{ owner_id: newId() }, "docs_owner_invalid"],
        ] as const) {
          const [status, body] = await app.call(ADA, "PATCH", url, bad);
          expect([status, code(body)], text(bad)).toEqual([BAD_REQUEST, want]);
        }
        const set = await app.ok(BOB, "PATCH", url, {
          title: "  Renamed  ",
          icon: "i".repeat(64),
          width: "full",
          status: "archived",
          verified: true,
        });
        expect(at(set, "title")).toEqual("Renamed");
        expect(at(set, "icon")).toEqual("i".repeat(64));
        expect([at(set, "width"), at(set, "status")]).toEqual(["full", "archived"]);
        expect(at(set, "verified", "by", "id")).toEqual(BOB);
        expect(at(set, "updated_by", "id")).toEqual(BOB);
        const kept = await app.ok(ADA, "PATCH", url, { width: "wide" });
        expect([at(kept, "title"), at(kept, "status")]).toEqual(["Renamed", "archived"]);
        expect(at(kept, "verified", "by", "id")).toEqual(BOB);
        const cleared = await app.ok(ADA, "PATCH", url, { icon: "", verified: false });
        expect([at(cleared, "icon"), at(cleared, "verified")]).toEqual([null, null]);
        let [status] = await app.call(BOB, "PATCH", url, { owner_id: BOB });
        expect(status).toBe(FORBIDDEN);
        const owned = await app.ok(ADA, "PATCH", url, { owner_id: BOB });
        expect(at(owned, "owner", "id")).toEqual(BOB);
        [status] = await app.call(CAROL, "PATCH", url, { title: "No" });
        expect(status).toBe(FORBIDDEN);
        const fields = await scalars<Json>(
          app.pool,
          "SELECT data->'fields' FROM omz.audit_log WHERE action = 'docs.page_updated' ORDER BY id",
        );
        expect(fields[0]).toEqual(["title", "icon", "width", "verified", "status"]);
        expect(fields.at(-1)).toEqual(["owner_id"]);
      });
    },
    TIMEOUT,
  );

  test(
    "reads hide what you cannot view and hang orphans under what you can",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const top = await app.page(ADA, "ENG", "Top");
        const hidden = await app.page(ADA, "ENG", "Hidden", top);
        const orphan = await app.page(ADA, "ENG", "Orphan", hidden);
        const deep = await app.page(ADA, "ENG", "Deep", orphan);
        const open = await app.spaceAcl("ENG");
        await app.restrict(hidden, [[person(ADA), Level.Admin]]);
        await app.ownAcl(orphan, open);
        await app.page(ADA, "ENG", "Seen", top);
        const old = await app.page(ADA, "ENG", "Old", top);
        await app.ok(ADA, "PATCH", `/api/v1/docs/pages/${old}`, { status: "archived" });
        const treeUri = "/api/v1/docs/spaces/ENG/tree";
        const [, adaTree, adaTag] = await app.raw(ADA, "GET", treeUri);
        const [, bobTree, bobTag] = await app.raw(BOB, "GET", treeUri);
        expect(adaTag).not.toBe(bobTag);
        expect(at(adaTree, "tree_rev")).not.toEqual(at(bobTree, "tree_rev"));
        expect(await app.cached(BOB, treeUri, bobTag)).toBe(NOT_MODIFIED);
        expect(await app.cached(BOB, treeUri, adaTag)).toBe(OK);
        expect(titles(adaTree)).toEqual(["Deep", "Hidden", "Orphan", "Overview", "Seen", "Top"]);
        expect(titles(bobTree)).toEqual(["Deep", "Orphan", "Overview", "Seen", "Top"]);
        const o = item(bobTree, "Orphan");
        expect([at(o, "parent_id"), at(o, "detached")]).toEqual([top, true]);
        expect(at(item(adaTree, "Orphan"), "detached")).toEqual(false);
        expect(at(item(adaTree, "Hidden"), "restricted")).toEqual(true);
        expect(at(item(bobTree, "Top"), "child_count")).toEqual(2);
        const archived = await app.ok(ADA, "GET", `${treeUri}?include=archived`);
        expect(at(item(archived, "Old"), "status")).toEqual("archived");
        const kids = await app.ok(BOB, "GET", `/api/v1/docs/pages/${top}/children`);
        expect(titles(kids)).toEqual(["Old", "Seen"]);
        const first = await app.ok(ADA, "GET", `/api/v1/docs/pages/${top}/children?limit=1`);
        expect(titles(first)).toEqual(["Hidden"]);
        const cursor = str(first, "next_cursor");
        const rest = await app.ok(ADA, "GET", `/api/v1/docs/pages/${top}/children?limit=5&cursor=${cursor}`);
        expect(titles(rest)).toEqual(["Old", "Seen"]);
        expect(at(rest, "next_cursor")).toBeNull();
        const up = await app.ok(BOB, "GET", `/api/v1/docs/pages/${deep}/ancestors`);
        const names = arr(up, "items").map((a) => at(a, "title"));
        expect(names).toEqual(["Top", "Orphan"]);
        const summary = await app.ok(BOB, "GET", `/api/v1/docs/pages/${orphan}?format=none`);
        expect(at(summary, "parent_id")).toBeNull();
        let under = await app.ok(BOB, "GET", `/api/v1/docs/pages/${top}/descendants?depth=5`);
        expect(text(under).includes("Deep"), text(under)).toBe(false);
        under = await app.ok(ADA, "GET", `/api/v1/docs/pages/${top}/descendants?depth=3`);
        expect(text(under).includes("Deep"), text(under)).toBe(true);
        const shallow = await app.ok(ADA, "GET", `/api/v1/docs/pages/${top}/descendants?depth=2`);
        expect(text(shallow).includes("Deep"), text(shallow)).toBe(false);
        const one = await app.ok(ADA, "GET", `/api/v1/docs/pages/${top}/descendants?depth=0`);
        expect(text(one).includes("Hidden") && !text(one).includes("Orphan"), text(one)).toBe(true);
        const most = await app.ok(ADA, "GET", `/api/v1/docs/pages/${top}/descendants?depth=9`);
        expect(text(most).includes("Deep"), text(most)).toBe(true);
        await app.bulkChildren("ENG", deep, 500);
        const full = await app.ok(ADA, "GET", `/api/v1/docs/pages/${deep}/descendants`);
        expect([arr(full, "items").length, at(full, "truncated")]).toEqual([500, false]);
        await app.page(ADA, "ENG", "One more", deep);
        const over = await app.ok(ADA, "GET", `/api/v1/docs/pages/${deep}/descendants`);
        expect([arr(over, "items").length, at(over, "truncated")]).toEqual([500, true]);
      });
    },
    TIMEOUT,
  );

  test(
    "stars and recent pages follow access order and filters",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        await app.space(ADA, "OPS");
        const a = await app.page(ADA, "ENG", "Alpha");
        const b = await app.page(ADA, "OPS", "Beta");
        const c = await app.page(ADA, "ENG", "Gamma");
        expect(await app.ok(BOB, "PUT", starUrl(a))).toEqual({ starred: true });
        await app.ok(BOB, "PUT", starUrl(b));
        await app.ok(BOB, "PUT", "/api/v1/docs/spaces/OPS/star");
        const list = await app.ok(BOB, "GET", "/api/v1/docs/starred");
        const kinds = arr(list, "items").map((i) => [
          at(i, "kind"),
          at(i, "kind") === "page" ? at(i, "page", "title") : at(i, "space", "key"),
        ]);
        expect(kinds).toEqual([
          ["space", "OPS"],
          ["page", "Beta"],
          ["page", "Alpha"],
        ]);
        const first = await app.ok(BOB, "GET", "/api/v1/docs/starred?limit=2");
        let cursor = str(first, "next_cursor");
        const rest = await app.ok(BOB, "GET", `/api/v1/docs/starred?limit=2&cursor=${cursor}`);
        expect(at(rest, "items", 0, "page", "title")).toEqual("Alpha");
        await app.restrict(b, [[person(ADA), Level.Admin]]);
        const after = await app.ok(BOB, "GET", "/api/v1/docs/starred");
        expect(arr(after, "items").length).toBe(2);
        const me = await app.ok(BOB, "GET", "/api/v1/docs/me");
        expect(at(me, "counts", "starred")).toEqual(2);
        let [status] = await app.call(BOB, "PUT", starUrl(b));
        expect(status).toBe(NOT_FOUND);
        await app.ok(ADA, "DELETE", `/api/v1/docs/pages/${c}`);
        [status] = await app.call(BOB, "PUT", starUrl(c));
        expect(status).toBe(NOT_FOUND);
        [status] = await app.call(BOB, "PUT", "/api/v1/docs/spaces/NOPE/star");
        expect(status).toBe(NOT_FOUND);
        expect(await app.ok(BOB, "DELETE", starUrl(a))).toEqual({ starred: false });
        expect(await app.ok(BOB, "DELETE", starUrl(a))).toEqual({ starred: false });
        await app.ok(ADA, "POST", `/api/v1/docs/pages/${c}/restore`);
        const d = await app.page(ADA, "OPS", "Delta");
        for (const p of [a, d, c]) {
          await app.ok(BOB, "GET", `/api/v1/docs/pages/${p}`);
        }
        await record(app.pool, BOB, d, true);
        const recent = await app.ok(BOB, "GET", "/api/v1/docs/recent");
        const order = arr(recent, "items").map((v) => at(v, "title"));
        expect(order).toEqual(["Delta", "Gamma", "Alpha"]);
        expect(titles(await app.ok(BOB, "GET", "/api/v1/docs/recent?space=ENG"))).toEqual(["Alpha", "Gamma"]);
        expect(titles(await app.ok(BOB, "GET", "/api/v1/docs/recent?edited=true"))).toEqual(["Delta"]);
        const page = await app.ok(BOB, "GET", "/api/v1/docs/recent?limit=1");
        cursor = str(page, "next_cursor");
        const next = await app.ok(BOB, "GET", `/api/v1/docs/recent?limit=1&cursor=${cursor}`);
        expect(titles(next)).toEqual(["Gamma"]);
        await app.restrict(c, [[person(ADA), Level.Admin]]);
        expect(titles(await app.ok(BOB, "GET", "/api/v1/docs/recent"))).toEqual(["Alpha", "Delta"]);
      });
    },
    TIMEOUT,
  );

  test(
    "personal spaces take a free key come back when deleted and survive a race",
    async () => {
      await withApp(async (app) => {
        await app.ok(BOB, "GET", "/api/v1/docs/me");
        await app.pool.unsafe("UPDATE omz.docs_spaces SET key = '~ada' WHERE owner_id = $1", [BOB]);
        const me = async (who: string) => await app.ok(who, "GET", "/api/v1/docs/me");
        const [one, two] = await Promise.all([me(ADA), me(ADA)]);
        expect(at(one, "personal_space", "key")).toEqual("~ada1");
        expect(at(one, "personal_space", "name")).toEqual("Ada");
        expect(at(one, "personal_space", "id")).toEqual(at(two, "personal_space", "id"));
        const space = id(at(one, "personal_space"));
        const count = await scalar<number>(
          app.pool,
          "SELECT count(*) FROM omz.docs_spaces WHERE owner_id = $1",
          [ADA],
        );
        expect(count).toBe(1);
        await app.pool.unsafe("UPDATE omz.docs_spaces SET deleted_at = now() WHERE id = $1", [space]);
        const back = await me(ADA);
        expect(id(at(back, "personal_space"))).toBe(space);
        const restored = await scalar<number>(
          app.pool,
          "SELECT count(*) FROM omz.audit_log WHERE action = 'docs.space_restored' AND target = $1",
          [`space:${space}`],
        );
        expect(restored).toBe(1);
        await me(ADA);
        const made = await scalar<number>(
          app.pool,
          "SELECT count(*) FROM omz.audit_log WHERE action = 'docs.space_created' AND target = $1",
          [`space:${space}`],
        );
        expect(made).toBe(1);
      });
    },
    TIMEOUT,
  );

  test(
    "pages are made from each format placed among siblings and read by section",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const pages = "/api/v1/docs/pages";
        const make = async (body: Json) => await app.call(ADA, "POST", pages, body);
        const doc = {
          type: "doc",
          content: [
            {
              type: "heading",
              attrs: { level: 1, blockId: "blk-h1" },
              content: [{ type: "text", text: "One" }],
            },
            { type: "paragraph", attrs: { blockId: "blk-p1" }, content: [{ type: "text", text: "first" }] },
            {
              type: "heading",
              attrs: { level: 1, blockId: "blk-h2" },
              content: [{ type: "text", text: "Two" }],
            },
            { type: "paragraph", attrs: { blockId: "blk-p2" }, content: [{ type: "text", text: "second" }] },
          ],
        };
        const fixed = newId();
        let [status, j] = await make({
          id: fixed,
          space_key: "ENG",
          title: "Json",
          format: "json",
          content: doc,
          width: "wide",
          icon: "x",
        });
        expect(status, text(j)).toBe(CREATED);
        expect([id(j), at(j, "width"), at(j, "icon")]).toEqual([fixed, "wide", "x"]);
        expect(arr(j, "outline").length).toBe(2);
        let [status2, body] = await make({ id: fixed, space_key: "ENG", title: "Again" });
        expect([status2, code(body)]).toEqual([CONFLICT, "docs_id_taken"]);
        const [hStatus, h] = await make({
          space_key: "ENG",
          title: "Html",
          format: "html",
          content: "<h1>Head</h1><p>para</p>",
          before_id: fixed,
        });
        expect(hStatus, text(h)).toBe(CREATED);
        const [mStatus, m] = await make({
          space_key: "ENG",
          title: "Md",
          format: "markdown",
          content: "# Md",
          after_id: fixed,
        });
        expect(mStatus, text(m)).toBe(CREATED);
        const tree = await app.ok(ADA, "GET", "/api/v1/docs/spaces/ENG/tree");
        expect(topTitles(tree)).toEqual(["Overview", "Html", "Json", "Md"]);
        for (const [bad, want] of [
          [{ space_key: "ENG", format: "json", content: { type: "nope" } }, "docs_invalid_content"],
          [{ space_key: "ENG", width: "huge" }, "docs_width_invalid"],
          [{ space_key: "ENG", title: "t".repeat(501) }, "docs_text_too_long"],
        ] as const) {
          const [got, out] = await make(bad);
          expect([got, code(out)], text(bad)).toEqual([BAD_REQUEST, want]);
        }
        [status2, body] = await make({
          space_key: "ENG",
          format: "markdown",
          content: "x".repeat(4 * 1024 * 1024 + 1),
        });
        expect([status2, code(body)]).toEqual([PAYLOAD_TOO_LARGE, "docs_content_too_large"]);
        const url = `${pages}/${fixed}`;
        const oneRead = await app.ok(ADA, "GET", `${url}?format=markdown&block=blk-h1`);
        const one = str(oneRead, "content");
        expect(one.includes("first") && !one.includes("second"), one).toBe(true);
        const plain = await app.ok(ADA, "GET", `${url}?format=text`);
        expect(at(plain, "content")).toEqual("One\nfirst\nTwo\nsecond");
        const htmlRead = await app.ok(ADA, "GET", `${url}?format=html&block=blk-p2`);
        const html = str(htmlRead, "content");
        expect(html.includes("second") && !html.includes("first"), html).toBe(true);
        const none = await app.ok(ADA, "GET", `${url}?format=none`);
        expect([at(none, "format"), at(none, "content")]).toEqual(["none", null]);
        [status, j] = await app.call(ADA, "GET", `${url}?block=nope`);
        expect(status).toBe(NOT_FOUND);
        [status, j] = await app.call(ADA, "GET", `${url}?format=pdf`);
        expect(status).toBe(BAD_REQUEST);
        const read = await app.ok(ADA, "GET", `${pages}/${id(h)}?format=markdown`);
        expect(str(read, "content").includes("para"), text(read)).toBe(true);
      });
    },
    TIMEOUT,
  );

  test(
    "a tree past twenty thousand pages is cut and says so",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "ENG");
        const p = await app.page(ADA, "ENG", "Parent");
        await app.bulkChildren("ENG", p, 19_998);
        const full = await app.ok(ADA, "GET", "/api/v1/docs/spaces/ENG/tree");
        expect([arr(full, "items").length, at(full, "truncated")]).toEqual([20_000, false]);
        await app.page(ADA, "ENG", "Last");
        const cut = await app.ok(ADA, "GET", "/api/v1/docs/spaces/ENG/tree");
        expect([arr(cut, "items").length, at(cut, "truncated")]).toEqual([20_000, true]);
        expect(at(cut, "next_cursor")).toBeNull();
      });
    },
    TIMEOUT,
  );

  test(
    "space writes check kind name text and admin grants and audit real changes",
    async () => {
      await withApp(async (app) => {
        const spaces = "/api/v1/docs/spaces";
        for (const [bad, status, want] of [
          [{ key: "ENG", name: "E", kind: "wiki" }, BAD_REQUEST, "docs_space_kind_invalid"],
          [{ key: "ENG", name: "  " }, BAD_REQUEST, "docs_name_required"],
          [{ key: "ENG", name: "n".repeat(201) }, BAD_REQUEST, "docs_text_too_long"],
          [{ key: "ENG", name: "E", description: "d".repeat(4001) }, BAD_REQUEST, "docs_text_too_long"],
          [{ key: "ENG", name: "E", icon: "i".repeat(65) }, BAD_REQUEST, "docs_text_too_long"],
          [
            { key: "ENG", name: "E", grants: [{ principal: person(ADA), level: "edit" }] },
            UNPROCESSABLE_ENTITY,
            "docs_space_no_admin",
          ],
          [
            { key: "ENG", name: "E", grants: [{ principal: person(BOB), level: "admin" }] },
            CONFLICT,
            "docs_access_lockout",
          ],
        ] as const) {
          const [got, body] = await app.call(ADA, "POST", spaces, bad);
          expect([got, code(body)], text(bad)).toEqual([status, want]);
        }
        let [status, mine] = await app.call(ADA, "POST", spaces, { kind: "personal" });
        expect([status, at(mine, "key")]).toEqual([CREATED, "~ada"]);
        [status, mine] = await app.call(ADA, "POST", spaces, { kind: "personal" });
        expect(status).toBe(OK);
        const made = await app.ok(ROOT, "POST", spaces, {
          key: "ENG",
          name: "n".repeat(200),
          description: "d".repeat(4000),
          icon: "i".repeat(64),
          grants: [{ principal: person(ADA), level: "admin" }],
        });
        expect(at(made, "icon")).toEqual("i".repeat(64));
        const url = `${spaces}/ENG`;
        await app.ok(ADA, "PATCH", url, { name: "n".repeat(200), icon: "", archived: true });
        const got = await app.ok(ADA, "GET", url);
        expect([at(got, "icon"), typeof at(got, "archived_at") === "string"]).toEqual([null, true]);
        const back = await app.ok(ADA, "PATCH", url, { archived: false, description: "short" });
        expect([at(back, "archived_at"), at(back, "description")]).toEqual([null, "short"]);
        const fields = await scalars<Json>(
          app.pool,
          "SELECT data->'fields' FROM omz.audit_log WHERE action = 'docs.space_updated' ORDER BY id",
        );
        expect(fields).toEqual([
          ["icon", "archived"],
          ["description", "archived"],
        ]);
      });
    },
    TIMEOUT,
  );

  test(
    "walks skip the trash only when asked and deep parents take no more levels",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "WALK");
        const acl = await app.spaceAcl("WALK");
        const chain = [await app.page(ADA, "WALK", "Top")];
        for (let level = 1; level <= 98; level++) {
          const parent = chain.at(-1) ?? null;
          const next = await scalar<string>(
            app.pool,
            "INSERT INTO omz.docs_pages (space_id, parent_id, position, title, acl_id) " +
              "SELECT id, $1, 'a', 'L' || $2::text, $3 FROM omz.docs_spaces WHERE key = 'WALK' " +
              "RETURNING id",
            [parent, level, acl],
          );
          chain.push(next);
        }
        const above = chain[97] as string;
        const deepest = chain[98] as string;
        await app.pool.unsafe(
          "UPDATE omz.docs_pages SET deleted_at = now(), trash_root = id WHERE id = $1",
          [deepest],
        );
        await rolledBack((rollback) =>
          app.pool.begin(async (sql) => {
            const tx = sql as unknown as Tx;
            const all = await down(tx, above, Below.All);
            expect([all.ids, all.height]).toEqual([[above, deepest], 1]);
            const live = await down(tx, above, Below.Live);
            expect([live.ids, live.height]).toEqual([[above], 0]);
            await fitsUnder(tx, null, 1);
            await fitsUnder(tx, above, 1);
            let refused: unknown = null;
            try {
              await fitsUnder(tx, deepest, 1);
            } catch (error) {
              refused = error;
            }
            expect(refused).toBeInstanceOf(OmzError);
            expect((refused as OmzError).body().error.code).toBe("docs_tree_too_deep");
            return rollback();
          }),
        );
      });
    },
    TIMEOUT,
  );

  test(
    "a purge is refused while a live page sits under the trashed root",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "PURGE");
        const top = await app.page(ADA, "PURGE", "Top");
        const child = await app.page(ADA, "PURGE", "Child", top);
        await app.ok(ADA, "DELETE", `/api/v1/docs/pages/${top}`);
        await app.pool.unsafe(
          "UPDATE omz.docs_pages SET deleted_at = NULL, trash_root = NULL WHERE id = $1",
          [child],
        );
        const forever = `/api/v1/docs/pages/${top}/forever`;
        const [status, body] = await app.call(ADA, "DELETE", forever);
        expect([status, code(body)]).toEqual([CONFLICT, "docs_not_trashed"]);
        const left = await scalar<number>(
          app.pool,
          "SELECT count(*) FROM omz.docs_pages WHERE id = ANY($1)",
          [[top, child]],
        );
        expect(left).toBe(2);
      });
    },
    TIMEOUT,
  );

  test(
    "create and update answer the page without its content or a visit",
    async () => {
      await withApp(async (app) => {
        await app.space(ADA, "BARE");
        const body = {
          space_key: "BARE",
          title: "Bare",
          format: "markdown",
          content: "# Bare\n\nsome words",
        };
        const created = await app.ok(ADA, "POST", "/api/v1/docs/pages", body);
        expect(at(created, "title")).toEqual("Bare");
        expect(at(created, "content"), text(created)).toBeNull();
        const page = `/api/v1/docs/pages/${id(created)}`;
        const patched = await app.ok(ADA, "PATCH", page, { title: "Bare two" });
        expect(at(patched, "title")).toEqual("Bare two");
        expect(at(patched, "content"), text(patched)).toBeNull();
        const visits = await scalar<number>(app.pool, "SELECT count(*) FROM omz.docs_visits");
        expect(visits).toBe(0);
      });
    },
    TIMEOUT,
  );

  test(
    "a template page lands where asked and waits for the template space lock",
    async () => {
      await withApp(async (app) => {
        const src = await app.space(ADA, "TSRC");
        await app.space(ADA, "TDST");
        const made = await app.ok(ADA, "POST", "/api/v1/docs/templates", {
          space_key: "TSRC",
          name: "Runbook",
          icon: "📘",
          markdown: "# Steps",
        });
        expect(at(made, "icon")).toEqual("📘");
        const used = `/api/v1/docs/templates/${id(made)}/use`;
        const x = await app.page(ADA, "TDST", "X");
        const c1 = await app.page(ADA, "TDST", "C1", x);
        const c2 = await app.page(ADA, "TDST", "C2", x);
        const spaceId = str(src, "id");
        const body = { space_key: "TDST", parent_id: x, after_id: c1, title: "U1" };
        await rolledBack((rollback) =>
          app.pool.begin(async (held) => {
            for (const k of keySet([spaceId])) {
              await held.unsafe("SELECT pg_advisory_xact_lock($1, $2)", [0x0d0c_7ee0, k]);
            }
            const [status, answer] = await app.call(ADA, "POST", used, body);
            expect([status, code(answer)]).toEqual([SERVICE_UNAVAILABLE, "docs_tree_busy"]);
            return rollback();
          }),
        );
        await app.ok(ADA, "POST", used, body);
        const before = { space_key: "TDST", parent_id: x, before_id: c2, title: "U2" };
        await app.ok(ADA, "POST", used, before);
        const kids = await app.ok(ADA, "GET", `/api/v1/docs/pages/${x}/children`);
        const order = arr(kids, "items").flatMap((k) => {
          const title = at(k, "title");
          return typeof title === "string" ? [title] : [];
        });
        expect(order).toEqual(["C1", "U1", "U2", "C2"]);
      });
    },
    TIMEOUT,
  );
});
