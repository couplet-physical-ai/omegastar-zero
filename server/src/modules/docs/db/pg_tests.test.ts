// PostgreSQL tests of the access decisions (`./acl.ts`), the access list rows (`./grants.ts`), the docs
// transactions (`./index.ts`) and what they stand on: callers, principals, the picker and the blob stores.
// Each test makes its own database from OMZ_TEST_DATABASE_URL and returns early when it is unset.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";

import {
  Actor,
  AppState,
  Config,
  Db,
  MIGRATOR,
  Migrator,
  OmzError,
  Secret,
  newId,
  onError,
  runMigrations,
  settings,
  setupAuthenticator,
  uuidFromU128,
  uuidSimple,
  type ErrorBody,
  type Executor,
  type Membership,
  type ModuleSpec,
  type OmzEnv,
  type Sql,
  type Tx,
} from "../../../core/index.ts";
import { TempDb } from "../../../core/testing.ts";
import { spec as identitySpec } from "../../identity/index.ts";
import { spec as peopleSpec } from "../../people/index.ts";
import * as blobs from "../blobs.ts";
import { BlobStore, type File as BlobFile } from "../blobs.ts";
import { Caller, Level, Origin, forgetPrincipals } from "../caller.ts";
import * as config from "../config.ts";
import { BLOB_STORE, StoreKind } from "../config.ts";
import {
  archived as archivedError,
  levelRequired,
  pageNotFound,
  personalPrivate,
  principalForm,
  spaceNotFound,
  unknownPrincipals,
  verifiedRequired,
} from "../error.ts";
import { spec as docsSpec } from "../index.ts";
import * as principals from "../principals.ts";
import { type Person, PrincipalQuery, UnitKind, personKey, unitKey } from "../principals.ts";
import { routes as resolveRoutes } from "../resolve.ts";
import * as acl from "./acl.ts";
import type { PageAccess, SpaceAccess } from "./acl.ts";
import * as grants from "./grants.ts";
import type { Grant } from "./grants.ts";
import * as db from "./index.ts";

const u = (n: number): string => uuidFromU128(BigInt(n));

/** Engineering; a member of the Platform team and the On call group. */
const ADA = u(0xa1);
/** Engineering. */
const BOB = u(0xb2);
/** No department. */
const CAROL = u(0xc3);
const ROOT = u(0xd4);
/** Inactive. */
const GONE = u(0xe5);
/** Their group membership cannot be read. */
const LOST = u(0xf6);
const NOBODY = u(0x999);
const ENG = u(0x100);
/** A department with no one in it. */
const OPS = u(0x101);
const PLATFORM = u(0x200);
const ONCALL = u(0x201);
const RW = ["docs:read", "docs:write"];

/** Every test may migrate four modules' schemas; bun's 5 s default is too short for that. */
const SLOW = 120_000; // ms

type Pg = Sql;

class TestDb {
  readonly #pools: Db[] = [];

  private constructor(
    private readonly temp: TempDb,
    readonly name: string,
    readonly url: string,
  ) {}

  static async create(): Promise<TestDb | null> {
    const temp = await TempDb.create();
    return temp === null ? null : new TestDb(temp, temp.name, temp.url);
  }

  /** A pool on this database, closed with it. */
  async connect(): Promise<Db> {
    const pool = await Db.connect(this.url);
    this.#pools.push(pool);
    return pool;
  }

  async close(): Promise<void> {
    for (const pool of this.#pools) {
      await pool.sql.end({ timeout: 1 }).catch(() => {});
    }
    await this.temp.drop();
  }
}

/** Runs `run` on a fresh test database, dropped afterwards; does nothing when no server is configured. */
async function withDb(run: (testDb: TestDb) => Promise<void>): Promise<void> {
  const testDb = await TestDb.create();
  if (testDb === null) return;
  try {
    await run(testDb);
  } finally {
    await testDb.close();
  }
}

function modules(): ModuleSpec[] {
  return [identitySpec(), peopleSpec(), docsSpec()];
}

/** A migrated state with the people above and the membership lookup installed. */
async function app(testDb: TestDb, cfg: Config): Promise<AppState> {
  const state = new AppState(cfg, modules(), setupAuthenticator);
  await state.attachDb(await testDb.connect());
  state.setMembership(membership);
  await seedPeople(state.db().sql);
  return state;
}

function keycloak(url: string): Config {
  const cfg = Config.default();
  cfg.keycloak = {
    url,
    adminUser: "test-admin",
    adminPassword: new Secret("test-password"),
  };
  return cfg;
}

async function membership(_: AppState, person: string): Promise<Membership> {
  if (person === LOST) {
    throw OmzError.unauthorized();
  }
  const groups = person === ADA ? ["/teams/platform", "/oncall"] : [];
  return { email: "", groups };
}

async function seedPeople(pool: Pg): Promise<void> {
  await pool.unsafe(
    "INSERT INTO omz.people_departments (id, name) VALUES ($1, 'Engineering'), ($2, 'Operations')",
    [ENG, OPS],
  );
  await pool.unsafe(
    "INSERT INTO omz.people (id, email, name, department_id, active) " +
      "SELECT id, lower(name) || '@example.org', name, dept, active " +
      "FROM unnest($1::uuid[], $2::text[], $3::uuid[], $4::bool[]) AS t(id, name, dept, active)",
    [
      [ADA, BOB, CAROL, ROOT, GONE, LOST],
      ["Ada", "Bob", "Carol", "Root", "Gone", "Lost"],
      [ENG, ENG, null, null, ENG, null],
      [true, true, true, true, false, true],
    ],
  );
}

/**
 * Serves the token endpoint and the group list (Platform under /teams, On call at the top, one department),
 * counting group list reads.
 */
class FakeKeycloak {
  #lists = 0;
  readonly url: string;
  readonly #server: ReturnType<typeof Bun.serve>;

  private constructor() {
    this.#server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.#answer(request),
    });
    this.url = `http://127.0.0.1:${this.#server.port}/kc`;
  }

  static start(): FakeKeycloak {
    return new FakeKeycloak();
  }

  lists(): number {
    return this.#lists;
  }

  stop(): void {
    void this.#server.stop(true);
  }

  #answer(request: Request): Response {
    const path = new URL(request.url).pathname;
    if (path === "/kc/realms/master/protocol/openid-connect/token") {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      return Response.json({ access_token: "test-token", expires_in: 3600 });
    }
    if (path === "/kc/admin/realms/omz/groups") {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
      this.#lists += 1;
      return Response.json([
        { id: u(0x2ff), name: "teams", path: "/teams" },
        { id: PLATFORM, name: "Platform", path: "/teams/platform" },
        { id: ONCALL, name: "On call", path: "/oncall" },
        { id: u(0x3ff), name: "Engineering", path: "/departments/engineering" },
      ]);
    }
    return new Response(null, { status: 404 });
  }
}

/** Runs `run` with a fake identity provider, stopped afterwards (Rust's `Drop`). */
async function withKeycloak(run: (kc: FakeKeycloak) => Promise<void>): Promise<void> {
  const kc = FakeKeycloak.start();
  try {
    await run(kc);
  } finally {
    kc.stop();
  }
}

/** An address nothing listens on. */
function closedUrl(): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = server.port;
  void server.stop(true);
  return `http://127.0.0.1:${port}/kc`;
}

function user(id: string, roles: readonly string[]): Actor {
  return Actor.user({ id, email: "", roles: [...roles] });
}

function apiKey(keyId: string, owner: string, scopes: readonly string[]): Actor {
  return Actor.apiKey({ key_id: keyId, owner, scopes: [...scopes] });
}

async function caller(state: AppState, id: string, roles: readonly string[]): Promise<Caller> {
  return Caller.resolve(state, user(id, roles), Origin.Direct);
}

/** `Result<T, ErrorBody>`. */
type Res<T> = { ok: T } | { err: ErrorBody };

function Ok<T>(value: T): Res<T> {
  return { ok: value };
}

function Err<T = never>(error: OmzError): Res<T> {
  return { err: error.body() };
}

function isRefusal(error: unknown): boolean {
  return error instanceof OmzError || (error as { name?: unknown } | null)?.name === "PostgresError";
}

/** What `run` returns, or the body of the error it throws (`omz_core::Result` → `Result<T, ErrorBody>`). */
async function body<T>(run: () => T | Promise<T>): Promise<Res<T>> {
  try {
    return { ok: await run() };
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return { err: OmzError.from(error).body() };
  }
}

/** [`body`] of a call whose value does not matter (`.map(|_| ())`). */
async function unit(run: () => unknown): Promise<Res<null>> {
  return body(async () => {
    await run();
    return null;
  });
}

/** `.is_ok()`. */
async function isOk(run: () => unknown): Promise<boolean> {
  return "ok" in (await unit(run));
}

function department(id: string): string {
  return unitKey(UnitKind.Department, id);
}

function team(id: string): string {
  return unitKey(UnitKind.Team, id);
}

function group(id: string): string {
  return unitKey(UnitKind.Group, id);
}

/** A plain `Uint8Array` copy, so bytes compare by content whatever buffer type carried them. */
function u8(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(bytes);
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** Rolled back when `body` ends, as a dropped sqlx transaction is. */
class Rollback extends Error {}

async function rolledBack<T>(
  open: (body: (tx: Tx) => Promise<never>) => Promise<unknown>,
  run: (tx: Tx) => Promise<T>,
): Promise<T> {
  let out: { value: T } | undefined;
  try {
    await open(async (tx) => {
      out = { value: await run(tx) };
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  if (out === undefined) throw new Error("the transaction body did not finish");
  return out.value;
}

/** A [`db.begin`] transaction, rolled back at the end. */
function inBegin<T>(state: AppState, run: (tx: Tx) => Promise<T>): Promise<T> {
  return rolledBack((inner) => db.begin(state, inner), run);
}

/** A [`db.snapshot`] transaction, rolled back at the end. */
function inSnapshot<T>(state: AppState, run: (tx: Tx) => Promise<T>): Promise<T> {
  return rolledBack((inner) => db.snapshot(state, inner), run);
}

const V1_SEED = String.raw`
        INSERT INTO omz.people (id, email, name) VALUES ('018f0000-0000-7000-8000-000000000001', 'v1@example.org', 'V1');
        INSERT INTO omz.docs_spaces (id, key, name, visibility, created_by) VALUES
          ('018f0000-0000-7000-8000-0000000000a1', 'eng-docs', 'Eng', 'members', '018f0000-0000-7000-8000-000000000001');
        INSERT INTO omz.docs_space_members (space_id, person_id, level) VALUES
          ('018f0000-0000-7000-8000-0000000000a1', '018f0000-0000-7000-8000-000000000001', 'read');
        INSERT INTO omz.docs_space_groups (space_id, group_key, level) VALUES
          ('018f0000-0000-7000-8000-0000000000a1', 'eng', 'write');
        INSERT INTO omz.docs_pages (id, space_id, position, title, content, created_by, updated_by) VALUES
          ('018f0000-0000-7000-8000-0000000000b1', '018f0000-0000-7000-8000-0000000000a1', 1, 'Home', '{"type":"doc"}',
           '018f0000-0000-7000-8000-000000000001', '018f0000-0000-7000-8000-000000000001');
        INSERT INTO omz.docs_revisions (page_id, version, title, content, author_id) VALUES
          ('018f0000-0000-7000-8000-0000000000b1', 1, 'Home', '{}', '018f0000-0000-7000-8000-000000000001');
        INSERT INTO omz.docs_comments (id, page_id, body, author_id) VALUES
          ('018f0000-0000-7000-8000-0000000000c1', '018f0000-0000-7000-8000-0000000000b1', 'hi', '018f0000-0000-7000-8000-000000000001');
        INSERT INTO omz.docs_attachments (id, page_id, file_name, content_type, bytes, uploaded_by) VALUES
          ('018f0000-0000-7000-8000-0000000000e1', '018f0000-0000-7000-8000-0000000000b1', 'a.txt', 'text/plain', '\x6869',
           '018f0000-0000-7000-8000-000000000001');`;

/** Every migrator: core's, then each module's. */
function allMigrators(specs: ModuleSpec[]): Migrator[] {
  const out: Migrator[] = [MIGRATOR];
  for (const spec of specs) {
    if (spec.migrations !== null) out.push(spec.migrations);
  }
  return out;
}

function unixMs(id: string): number {
  return Number.parseInt(uuidSimple(id).slice(0, 12), 16);
}

describe("docs db (PostgreSQL)", () => {
  test(
    "the schema migrates over a seeded v1 database and keeps its rows",
    () =>
      withDb(async (testDb) => {
        const database = await testDb.connect();
        const specs = modules();
        const all = allMigrators(specs);
        const docs = specs.find((spec) => spec.id === "docs")?.migrations;
        if (docs === null || docs === undefined) throw new Error("docs has migrations");
        const v1 = new Migrator(docs.migrations.filter((migration) => migration.version < 8002));
        const first = all.filter((m) => m !== docs);
        first.push(v1);
        await runMigrations(database.sql, first);
        await database.sql.unsafe(V1_SEED).simple();
        await runMigrations(database.sql, all);
        await runMigrations(database.sql, all);
        const [counts] = await database.sql
          .unsafe(
            "SELECT (SELECT count(*) FROM omz.docs_v1_spaces), (SELECT count(*) FROM omz.docs_v1_space_groups), " +
              "(SELECT count(*) FROM omz.docs_v1_pages), (SELECT count(*) FROM omz.docs_v1_comments), " +
              "(SELECT count(*) FROM omz.docs_v1_attachments), (SELECT count(*) FROM omz.docs_spaces)",
          )
          .values();
        expect(counts).toEqual([1, 1, 1, 1, 1, 0]);
      }),
    SLOW,
  );

  test(
    "uuid v7 ids rise on a connection even when the clock falls behind",
    () =>
      withDb(async (testDb) => {
        const database = await testDb.connect();
        await runMigrations(database.sql, allMigrators(modules()));
        const conn = await database.sql.reserve();
        try {
          const batch = "SELECT omz.docs_uuid_v7() FROM generate_series(1, 5000)";
          const ids: string[] = (await conn.unsafe(batch).values()).map((row) => row[0] as string);
          ids.push(...(await conn.unsafe(batch).values()).map((row) => row[0] as string));
          const now = Date.now();
          for (const id of ids) {
            const simple = uuidSimple(id);
            const version = Number.parseInt(simple.charAt(12), 16);
            const rfc4122 = (Number.parseInt(simple.slice(16, 18), 16) & 0xc0) === 0x80;
            expect({ id, seen: [version, rfc4122] }).toEqual({ id, seen: [7, true] });
            expect({ id, near: Math.abs(unixMs(id) - now) < 60_000 }).toEqual({ id, near: true });
          }
          expect(ids.slice(1).every((id, i) => (ids[i] as string) < id)).toBe(true);
          const ahead = (BigInt(now) + 3_600_000n) * 4096n;
          await conn.unsafe("SELECT set_config('omz_docs.uuid_v7_tick', $1, false)", [ahead.toString()]);
          const next = [
            (await conn.unsafe("SELECT omz.docs_uuid_v7()").values())[0]?.[0] as string,
            (await conn.unsafe("SELECT omz.docs_uuid_v7()").values())[0]?.[0] as string,
          ];
          const ticks = next.map((id) => [
            unixMs(id),
            Number.parseInt(uuidSimple(id).slice(12, 16), 16) & 0x0fff,
          ]);
          expect(ticks).toEqual([
            [now + 3_600_000, 1],
            [now + 3_600_000, 2],
          ]);
        } finally {
          conn.release();
        }
      }),
    SLOW,
  );

  test(
    "trigram indexes exist only where pg_trgm can be installed",
    async () => {
      for (const blocked of [false, true]) {
        const testDb = await TestDb.create();
        if (testDb === null) return;
        try {
          const database = await testDb.connect();
          if (blocked) {
            await database.sql
              .unsafe(
                "CREATE SCHEMA omz; " +
                  "CREATE FUNCTION omz.show_trgm(text) RETURNS text[] LANGUAGE sql IMMUTABLE AS 'SELECT ARRAY[]::text[]'",
              )
              .simple();
          }
          await runMigrations(database.sql, allMigrators(modules()));
          const [found] = await database.sql
            .unsafe(
              "SELECT omz.docs_trgm_schema(), " +
                "(SELECT count(*) FROM pg_indexes WHERE schemaname = 'omz' AND indexname LIKE 'docs%trgm%')",
            )
            .values();
          const want = blocked ? [null, 0] : ["omz", 3];
          expect({ blocked, found }).toEqual({ blocked, found: want });
        } finally {
          await testDb.close();
        }
      }
    },
    SLOW,
  );

  test(
    "callers carry their people group and role keys",
    () =>
      withDb((testDb) =>
        withKeycloak(async (kc) => {
          const state = await app(testDb, keycloak(kc.url));
          const key = apiKey(u(0x5e), ADA, ["docs:read"]);
          const refused: Res<string[]> = Err(verifiedRequired());
          const cases: [Actor, Res<string[]>][] = [
            [
              user(ADA, RW),
              Ok([
                department(ENG),
                "everyone",
                group(ONCALL),
                personKey(ADA),
                "role:docs:read",
                "role:docs:write",
                team(PLATFORM),
              ]),
            ],
            [
              key,
              Ok([department(ENG), "everyone", group(ONCALL), personKey(ADA), "role:docs:read", team(PLATFORM)]),
            ],
            [user(CAROL, []), Ok(["everyone", personKey(CAROL)])],
            [user(LOST, []), Ok(["everyone", personKey(LOST)])],
            [user(GONE, RW), refused],
            [user(NOBODY, RW), refused],
            [Actor.anonymous(), refused],
            [Actor.setup(), refused],
          ];
          for (const [actor, want] of cases) {
            const got = await body(async () => [...(await Caller.resolve(state, actor, Origin.Direct)).keys()]);
            expect({ actor: actor.data, got }).toEqual({ actor: actor.data, got: want });
          }
        }),
      ),
    SLOW,
  );

  test(
    "callers tell who they are and what they may do",
    () =>
      withDb(async (testDb) => {
        const state = await app(testDb, Config.default());
        const keyId = u(0x5e);
        const key = (owner: string, scopes: string[]) => apiKey(keyId, owner, scopes);
        const resolve = (actor: Actor, origin: Origin) => Caller.resolve(state, actor, origin);
        const ada = await resolve(user(ADA, RW), Origin.Direct);
        const agent = await resolve(key(ADA, ["docs:read"]), Origin.Agent);
        const root = await resolve(user(ROOT, ["admin"]), Origin.Direct);
        const rootKey = await resolve(key(ROOT, ["admin"]), Origin.Direct);
        const docsAdmin = await resolve(user(BOB, ["docs:admin"]), Origin.Direct);
        const cases: [string, Caller, [boolean, boolean, boolean, string | null], [Res<null>, Res<null>]][] = [
          ["ada", ada, [false, false, false, null], [Ok(null), Ok(null)]],
          ["agent", agent, [false, false, true, keyId], [Ok(null), forbidden("docs:write")]],
          ["root", root, [true, true, false, null], [Ok(null), Ok(null)]],
          ["root key", rootKey, [false, true, false, keyId], [Ok(null), Ok(null)]],
          ["docs admin", docsAdmin, [false, true, false, null], [forbidden("docs:read"), forbidden("docs:write")]],
        ];
        for (const [who, c, facts, gates] of cases) {
          const factsSeen = [c.superAdmin(), c.docsAdmin(), c.viaAgent(), c.apiKeyId()];
          expect({ who, seen: factsSeen }).toEqual({ who, seen: facts });
          const opened = [await unit(() => c.read()), await unit(() => c.write())];
          expect({ who, opened }).toEqual({ who, opened: gates });
        }
        expect([ada.personId(), ada.actor()]).toEqual([ADA, user(ADA, RW)]);
        const p = ada.principals();
        expect([p.person_id, p.email, p.name]).toEqual([ADA, "ada@example.org", "Ada"]);
        expect(p.keys).toEqual([department(ENG), "everyone", personKey(ADA)]);
      }),
    SLOW,
  );

  test(
    "principals are reused until forgotten or read fresh",
    () =>
      withDb((testDb) =>
        withKeycloak(async (kc) => {
          const state = await app(testDb, keycloak(kc.url));
          const pool = state.db().sql;
          const setActive = async (active: boolean) => {
            await pool.unsafe("UPDATE omz.people SET active = $2 WHERE id = $1", [ADA, active]);
          };
          const ada = user(ADA, RW);
          const resolves = () => isOk(() => Caller.resolve(state, ada, Origin.Direct));
          expect(await resolves()).toBe(true);
          expect(kc.lists()).toBe(1);
          await setActive(false);
          expect(await resolves()).toBe(true); // cached principals are reused
          expect(await Caller.reader(state, ADA)).not.toBeNull();
          const fresh = await unit(() => Caller.resolveFresh(state, ada, Origin.Direct));
          expect(fresh).toEqual(Err(verifiedRequired()));
          expect(await resolves()).toBe(false); // a fresh read replaces the cached principals
          await setActive(true);
          expect(await resolves()).toBe(true);
          expect(kc.lists()).toBe(1); // the group directory is reused
          await setActive(false);
          forgetPrincipals(state);
          expect(await resolves()).toBe(false); // forgotten principals are read again
          await setActive(true);
          expect(await resolves()).toBe(true);
          expect(kc.lists()).toBe(2); // a forgotten directory is read again
        }),
      ),
    SLOW,
  );

  test(
    "readers are people as themselves",
    () =>
      withDb(async (testDb) => {
        const state = await app(testDb, Config.default());
        const root = await Caller.reader(state, ROOT);
        if (root === null) throw new Error("root reads");
        expect(root.actor()).toEqual(Actor.user({ id: ROOT, email: "root@example.org", roles: [] }));
        expect(root.keys()).toEqual(["everyone", personKey(ROOT)]);
        expect(!root.superAdmin() && !root.viaAgent()).toBe(true);
        for (const nobody of [GONE, NOBODY]) {
          expect({ nobody, reader: await Caller.reader(state, nobody) }).toEqual({ nobody, reader: null });
        }
      }),
    SLOW,
  );

  test(
    "without a readable identity provider teams and groups confer nothing",
    () =>
      withDb(async (testDb) => {
        for (const cfg of [Config.default(), keycloak(closedUrl())]) {
          const state = await app(testDb, cfg);
          const ada = await caller(state, ADA, []);
          expect(ada.keys()).toEqual([department(ENG), "everyone", personKey(ADA)]);
          expect((await principals.directory(state)).unit(PLATFORM)).toBeNull();
          await state.db().sql.unsafe("DELETE FROM omz.people; DELETE FROM omz.people_departments").simple();
        }
      }),
    SLOW,
  );

  test(
    "new grants must name someone who exists",
    () =>
      withDb((testDb) =>
        withKeycloak(async (kc) => {
          const state = await app(testDb, keycloak(kc.url));
          const conn = await state.db().sql.reserve();
          try {
            const unknown = (bad: string[]): Res<null> => Err(unknownPrincipals(bad));
            const cases: [string[], Res<null>][] = [
              [["everyone", "role:anything"], Ok(null)],
              [[personKey(ADA), department(ENG), department(OPS), team(PLATFORM), group(ONCALL)], Ok(null)],
              [[personKey(GONE)], unknown([personKey(GONE)])],
              [[personKey(NOBODY)], unknown([personKey(NOBODY)])],
              [[department(NOBODY)], unknown([department(NOBODY)])],
              [
                [group(PLATFORM), team(ONCALL), team(NOBODY), "everyone"],
                unknown([group(PLATFORM), team(ONCALL), team(NOBODY)]),
              ],
              [
                [`person:${uuidSimple(ADA)}`, "Everyone"],
                Err(principalForm([`person:${uuidSimple(ADA)}`, "Everyone"])),
              ],
              [[], Ok(null)],
            ];
            for (const [keys, want] of cases) {
              const got = await unit(() => principals.validate(conn, state, keys));
              expect({ keys, got }).toEqual({ keys, got: want });
            }
            const list = await grants.newAcl(conn, [[personKey(GONE), Level.View]], null);
            const kept: [string, Level][] = [
              [personKey(GONE), Level.Edit],
              ["everyone", Level.View],
            ];
            const check: [string | null, [string, Level][], Res<null>][] = [
              [list, kept, Ok(null)],
              [null, [[personKey(GONE), Level.View]], unknown([personKey(GONE)])],
              [list, [[personKey(NOBODY), Level.View]], unknown([personKey(NOBODY)])],
            ];
            for (const [on, given, want] of check) {
              const got = await unit(() => grants.checkNew(conn, state, on, given));
              expect({ on, given, got }).toEqual({ on, given, got: want });
            }
          } finally {
            conn.release();
          }
        }),
      ),
    SLOW,
  );

  test(
    "access lists hold exactly their grants with current labels",
    () =>
      withDb((testDb) =>
        withKeycloak(async (kc) => {
          const state = await app(testDb, keycloak(kc.url));
          const conn = await state.db().sql.reserve();
          try {
            const first: [string, Level][] = [
              ["everyone", Level.View],
              [personKey(ADA), Level.Admin],
              [department(ENG), Level.Edit],
              [department(OPS), Level.Comment],
              [team(PLATFORM), Level.Comment],
              [group(PLATFORM), Level.View],
              ["role:ops", Level.View],
            ];
            const list = await grants.newAcl(conn, first, BOB);
            const adaGrant = adaGrantOf();
            const listed: Grant[] = [
              adaGrant,
              { ...grant(department(ENG), "department", "Engineering", Level.Edit), member_count: 2 },
              ops(null),
              grant(team(PLATFORM), "team", "Platform", Level.Comment),
              everyone(Level.View),
              { ...grant(group(PLATFORM), "group", "", Level.View), gone: true },
              grant("role:ops", "role", "ops", Level.View),
            ];
            expect(await grants.list(conn, state, list)).toEqual(listed);
            await conn.unsafe("DELETE FROM omz.people_departments WHERE id = $1", [OPS]);
            const opsNow = await grants.list(conn, state, list);
            expect(opsNow.find((g) => g.principal === department(OPS)) ?? null).toEqual(ops(true));
            const second: [string, Level][] = [
              ["everyone", Level.Comment],
              [personKey(ADA), Level.Admin],
            ];
            await grants.replace(conn, list, second, CAROL);
            expect(await grants.list(conn, state, list)).toEqual([adaGrant, everyone(Level.Comment)]);
            const rows = await conn
              .unsafe(
                "SELECT principal, level, granted_by FROM omz.docs_acl_grants WHERE acl_id = $1 ORDER BY principal",
                [list],
              )
              .values();
            expect([...rows]).toEqual([
              ["everyone", 2, CAROL],
              [personKey(ADA), 4, BOB],
            ]);
          } finally {
            conn.release();
          }
        }),
      ),
    SLOW,
  );

  test(
    "personal spaces take no grants and team spaces start from defaults",
    () =>
      withDb((testDb) =>
        withKeycloak(async (kc) => {
          const state = await app(testDb, keycloak(kc.url));
          const conn = await state.db().sql.reserve();
          try {
            const mine: [string, Level][] = [[personKey(ADA), Level.Admin]];
            const personalAcl = await newAcl(conn, mine);
            const personal = await newSpace(conn, "~ada", personalAcl, ADA);
            const teamAcl = await newAcl(conn, []);
            const teamSpace = await newSpace(conn, "ENG", teamAcl, null);
            const everyoneView: [string, Level] = ["everyone", Level.View];
            const cases: [string, [string, Level][], Res<null>][] = [
              [personal, [...mine], Ok(null)],
              [personal, [], Ok(null)],
              [personal, [mine[0] as [string, Level], everyoneView], Err(personalPrivate())],
              [personal, [[personKey(BOB), Level.View]], Err(personalPrivate())],
              [teamSpace, [everyoneView], Ok(null)],
              [NOBODY, [everyoneView], Ok(null)],
            ];
            for (const [space, given, want] of cases) {
              const got = await unit(() => grants.checkPrivate(conn, space, given));
              expect({ space, given, got }).toEqual({ space, given, got: want });
            }
            const defaults: [string, [string, Level][]][] = [
              [
                ADA,
                [
                  ["everyone", Level.View],
                  [personKey(ADA), Level.Admin],
                  [department(ENG), Level.Edit],
                ],
              ],
              [
                CAROL,
                [
                  ["everyone", Level.View],
                  [personKey(CAROL), Level.Admin],
                ],
              ],
            ];
            for (const [person, want] of defaults) {
              const who = await caller(state, person, RW);
              expect({ person, got: grants.spaceDefaults(who) }).toEqual({ person, got: want });
            }
          } finally {
            conn.release();
          }
        }),
      ),
    SLOW,
  );

  test(
    "page levels follow the governing list and the admin overrides",
    () =>
      withDb(async (testDb) => {
        const state = await app(testDb, Config.default());
        const w = await world(state);
        const { ada, bob, carol, root } = await cast(state);
        const gone: Seen = Err(pageNotFound());
        const cases: [Caller, string, Seen][] = [
          [ada, w.inherit, Ok([Level.View, false, false])],
          [ada, w.restricted, Ok([Level.Edit, false, false])],
          [ada, w.trashed, gone],
          [ada, w.archived, Ok([Level.Edit, false, false])],
          [ada, w.personal, Ok([Level.Admin, false, true])],
          [ada, w.hidden, gone],
          [ada, w.deleted, gone],
          [ada, NOBODY, gone],
          [bob, w.inherit, Ok([Level.Admin, false, true])],
          [bob, w.restricted, Ok([Level.Admin, false, true])],
          [bob, w.personal, gone],
          [carol, w.restricted, gone],
          [carol, w.shy, Ok([Level.View, false, false])],
          [root, w.inherit, Ok([Level.Admin, false, true])],
          [root, w.restricted, Ok([Level.Admin, true, true])],
          [root, w.shy, Ok([Level.Admin, true, true])],
          [root, w.personal, gone],
          [root, w.hidden, gone],
        ];
        for (const [who, page, want] of cases) {
          const ways = await inBegin(state, (tx) =>
            inSnapshot(state, async (snapshot) => [
              await seen(() => acl.page(state, who, page)),
              await seen(() => acl.pageOn(snapshot, who, page)),
              await seen(() => acl.pageIn(tx, who, page)),
              await seen(() => acl.pageForUpdateIn(tx, who, page)),
            ]),
          );
          const label = `${who.personId()} on ${page}`;
          expect({ label, ways }).toEqual({ label, ways: [want, want, want, want] });
        }
      }),
    SLOW,
  );

  test(
    "page access names the page and its state",
    () =>
      withDb(async (testDb) => {
        const state = await app(testDb, Config.default());
        const w = await world(state);
        const { ada } = await cast(state);
        const restricted = await acl.page(state, ada, w.restricted);
        const want = {
          page_id: w.restricted,
          space_id: w.eng,
          space_key: "ENG",
          parent_id: null,
          acl_id: w.ada_acl,
          own_acl: true,
          trashed: false,
          archived: false,
          level: Level.Edit,
          break_glass: false,
          sees_all: false,
        };
        expect(restricted).toEqual(want as PageAccess);
        const trashed = await inBegin(state, async (tx) => [
          await acl.pageAny(state, ada, w.trashed),
          await acl.pageAnyIn(tx, ada, w.trashed),
        ]);
        for (const access of trashed) {
          expect([access.trashed, access.acl_id, access.own_acl]).toEqual([true, w.eng_acl, false]);
          expect(await unit(() => acl.untrashed(access))).toEqual(Err(pageNotFound()));
        }
        const archived = await acl.page(state, ada, w.archived);
        expect([archived.archived, archived.space_id]).toEqual([true, w.arch]);
        expect(await unit(() => archived.require(Level.View))).toEqual(Ok(null));
        expect(await unit(() => archived.require(Level.Edit))).toEqual(Err(archivedError()));
      }),
    SLOW,
  );

  test(
    "spaces answer to a space grant or one visible page",
    () =>
      withDb(async (testDb) => {
        const state = await app(testDb, Config.default());
        const w = await world(state);
        const { ada, bob, carol, root } = await cast(state);
        const gone: SpaceSeen = Err(spaceNotFound());
        const cases: [Caller, string, SpaceSeen][] = [
          [ada, "ENG", Ok([Level.View, false])],
          [bob, "ENG", Ok([Level.Admin, true])],
          [root, "ENG", Ok([Level.Admin, true])],
          [carol, "RESTR", Ok([null, false])],
          [ada, "RESTR", gone],
          [bob, "RESTR", Ok([Level.View, false])],
          [root, "RESTR", Ok([Level.Admin, true])],
          [ada, "~ada", Ok([Level.Admin, true])],
          [bob, "~ada", gone],
          [root, "~ada", gone],
          [ada, "ARCH", Ok([Level.Edit, false])],
          [ada, "HID", gone],
          [ada, "DEL", gone],
          [ada, "NOPE", gone],
        ];
        for (const [who, key, want] of cases) {
          const ways = await inBegin(state, async (tx) => [
            await body(async (): Promise<[Level | null, boolean]> => {
              const s = await acl.space(state, who, key);
              return [s.level, s.sees_all];
            }),
            await body(async (): Promise<[Level | null, boolean]> => {
              const s = await acl.spaceIn(tx, who, key);
              return [s.level, s.sees_all];
            }),
          ]);
          const label = `${who.personId()} on ${key}`;
          expect({ label, ways }).toEqual({ label, ways: [want, want] });
        }
        const arch = await acl.space(state, ada, "ARCH");
        const want = {
          space_id: w.arch,
          key: "ARCH",
          acl_id: w.arch_acl,
          kind: "team",
          archived: true,
          level: Level.Edit,
          sees_all: false,
        };
        expect(arch).toEqual(want as SpaceAccess);
        expect(await unit(() => arch.require(Level.Edit))).toEqual(Err(archivedError()));
        const personal = await acl.space(state, ada, "~ada");
        expect([personal.kind, personal.archived]).toEqual(["personal", false]);
        const carolRestr = await acl.space(state, carol, "RESTR");
        expect(await unit(() => carolRestr.require(Level.View))).toEqual(Err(levelRequired(Level.View)));
      }),
    SLOW,
  );

  test(
    "levels decided in a transaction hold until it ends",
    () =>
      withDb(async (testDb) => {
        const state = await app(testDb, Config.default());
        const w = await world(state);
        const { ada } = await cast(state);
        const free = [await canChange(state, w.eng_acl), await canChange(state, w.ada_acl)];
        expect(free).toEqual([true, true]);
        const shared = await inBegin(state, async (tx) => {
          await acl.pageIn(tx, ada, w.restricted);
          return [
            await canChange(state, w.eng_acl),
            await canChange(state, w.ada_acl),
            await canHold(state, w.ada_acl),
            await canShareRow(state, w.restricted),
          ];
        });
        expect(shared).toEqual([false, false, true, true]);
        const updating = await inBegin(state, async (tx) => {
          await acl.pageForUpdateIn(tx, ada, w.restricted);
          return [await canChange(state, w.ada_acl), await canShareRow(state, w.restricted)];
        });
        expect(updating).toEqual([false, false]);
        const spaceHeld = await inBegin(state, async (tx) => {
          await acl.spaceIn(tx, ada, "ENG");
          return [await canChange(state, w.eng_acl), await canChange(state, w.ada_acl)];
        });
        expect(spaceHeld).toEqual([false, true]);
        const changing = await inBegin(state, async (tx) => {
          await acl.holdForChange(tx, w.eng_acl);
          return [await canHold(state, w.eng_acl), await canHold(state, w.ada_acl)];
        });
        expect(changing).toEqual([false, true]);
      }),
    SLOW,
  );

  test(
    "writes wait three seconds for a lock and snapshots read one moment",
    () =>
      withDb(async (testDb) => {
        const state = await app(testDb, Config.default());
        const setting =
          "SELECT current_setting('lock_timeout'), current_setting('transaction_isolation'), " +
          "current_setting('transaction_read_only')";
        const seenSettings = await db.begin(state, (write) =>
          inSnapshot(state, async (read) => [
            (await write.unsafe(setting).values())[0],
            (await read.unsafe(setting).values())[0],
          ]),
        );
        expect(seenSettings).toEqual([
          settingsOf(db.LOCK_TIMEOUT, "read committed", "off"),
          settingsOf("0", "repeatable read", "on"),
        ]);
        const [after] = await state.db().sql.unsafe("SELECT current_setting('lock_timeout')").values();
        expect(after?.[0]).toBe("0"); // the timeout ends with the transaction
      }),
    SLOW,
  );

  test(
    "break glass reads and audited changes say who and how",
    () =>
      withDb(async (testDb) => {
        const state = await app(testDb, Config.default());
        const w = await world(state);
        const { ada, root } = await cast(state);
        for (const [who, page] of [
          [root, w.restricted],
          [root, w.inherit],
          [ada, w.restricted],
        ] as [Caller, string][]) {
          const access = await acl.page(state, who, page);
          await acl.auditBreakGlass(state, who, access);
        }
        const pool = state.db().sql;
        const rows = await pool.unsafe("SELECT actor_id, action, target, data FROM omz.audit_log ORDER BY id").values();
        const read = [ROOT, "docs.break_glass", `page:${w.restricted}`, { space_id: w.eng }];
        expect([...rows]).toEqual([read]);
        const keyId = u(0x5e);
        const key = apiKey(keyId, ADA, RW);
        const agent = await Caller.resolve(state, key, Origin.Agent);
        const [byAgent, byAda] = await db.begin(state, async (tx) => {
          const data: Record<string, unknown> = {};
          data["n"] = 1;
          const first = await db.audit(tx, agent, "docs.test", "page:x", data);
          const second = await db.audit(tx, ada, "docs.test", "page:y", {});
          return [first, second];
        });
        const recorded = await pool
          .unsafe("SELECT id, actor_id, data FROM omz.audit_log WHERE action = 'docs.test' ORDER BY id")
          .values();
        const agentData = { n: 1, api_key_id: keyId, via_agent: true };
        expect([...recorded]).toEqual([
          [byAgent, ADA, agentData],
          [byAda, ADA, {}],
        ]);
        const adaTag = [...text(ada.keys().join("\n")), 0];
        const rootTag = [...text(root.keys().join("\n")), 1];
        expect([[...acl.keysTag(ada)], [...acl.keysTag(root)]]).toEqual([adaTag, rootTag]);
        expect(ada.keys().length > 1).toBe(true);
      }),
    SLOW,
  );

  test(
    "files keep their bytes in the store they were saved to",
    () =>
      withDb((testDb) =>
        withTempDir(async (dir) => {
          const state = await app(testDb, inDir(dir));
          const conn = await state.db().sql.reserve();
          try {
            const [keyId, agent] = await adaAgent(state, conn);
            const ada = await caller(state, ADA, RW);
            const hello = text("hello");
            const pg = await blobs.save(conn, state, agent, "text/plain", hello);
            const again = await blobs.save(conn, state, ada, "text/plain", hello);
            expect([u8(pg.sha256), pg.size_bytes, pg.content_type, pg.store]).toEqual([
              u8(blobs.sha256(hello)),
              5,
              "text/plain",
              StoreKind.Pg,
            ]);
            expect([u8(again.sha256), again.store, again.id === pg.id]).toEqual([
              u8(pg.sha256),
              StoreKind.Pg,
              false,
            ]);
            const [stored] = await conn.unsafe("SELECT count(*) FROM omz.docs_blobs").values();
            expect(stored?.[0]).toBe(1);
            expect(await fileRow(conn, pg.id)).toEqual([ADA, keyId, true, "pg"]);
            await settings.set(conn, BLOB_STORE, "fs");
            const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
            const fsFile = await blobs.save(conn, state, ada, "image/png", png);
            expect([fsFile.store, fsFile.size_bytes]).toEqual([StoreKind.Fs, 4]);
            expect(await fileRow(conn, fsFile.id)).toEqual([ADA, null, false, "fs"]);
            const shard = join(dir, "docs-blobs", ((fsFile.sha256[0] ?? 0) as number).toString(16).padStart(2, "0"));
            const onDisk = join(shard, hex(fsFile.sha256));
            const names = readdirSync(shard).map((name) => join(shard, name));
            expect(names).toEqual([onDisk]); // no partial file is left behind
            expect(u8(readFileSync(onDisk))).toEqual(png);
            const loaded = [
              loadedOf(await blobs.load(conn, state, pg.id)),
              loadedOf(await blobs.load(conn, state, fsFile.id)),
              loadedOf(await blobs.load(conn, state, NOBODY)),
            ];
            expect(loaded).toEqual([loadedOf([pg, hello]), loadedOf([fsFile, png]), null]);
            const store = BlobStore.of(state, StoreKind.Fs);
            expect(store).toEqual(BlobStore.Fs(join(dir, "docs-blobs")));
            expect([store.kind(), BlobStore.Pg.kind()]).toEqual([StoreKind.Fs, StoreKind.Pg]);
          } finally {
            conn.release();
          }
        }),
      ),
    SLOW,
  );

  test(
    "files fail when their bytes are gone or the store is unknown",
    () =>
      withDb((testDb) =>
        withTempDir(async (dir) => {
          const state = await app(testDb, inDir(dir));
          const conn = await state.db().sql.reserve();
          try {
            const ada = await caller(state, ADA, RW);
            const pg = await blobs.save(conn, state, ada, "text/plain", text("hello"));
            await settings.set(conn, BLOB_STORE, "fs");
            const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
            const fsFile = await blobs.save(conn, state, ada, "image/png", png);
            const onDisk = join(
              dir,
              "docs-blobs",
              ((fsFile.sha256[0] ?? 0) as number).toString(16).padStart(2, "0"),
              hex(fsFile.sha256),
            );
            writeFileSync(onDisk, "tampered");
            const store = BlobStore.of(state, StoreKind.Fs);
            expect(u8(await store.put(conn, png))).toEqual(u8(fsFile.sha256));
            // existing content is never rewritten
            expect(readFileSync(onDisk, "utf8")).toBe("tampered");
            await conn.unsafe("DELETE FROM omz.docs_blobs");
            unlinkSync(onDisk);
            const lost = [
              await code(() => blobs.load(conn, state, pg.id)),
              await code(() => blobs.load(conn, state, fsFile.id)),
            ];
            expect(lost).toEqual(["docs_blob_missing", "docs_blob_missing"]);
            await settings.set(conn, BLOB_STORE, "s3");
            const unknown = [
              await code(() => config.blobStore(conn)),
              await code(() => blobs.save(conn, state, ada, "text/plain", text("x"))),
            ];
            expect(unknown).toEqual(["docs_blob_store_unknown", "docs_blob_store_unknown"]);
            // TS only: a stored float (read back as an F64) is no store name: `from_value::<String>` fails, a 500.
            await conn.unsafe("UPDATE omz.settings SET value = '1.0'::jsonb WHERE key = $1", [BLOB_STORE]);
            expect(await code(() => config.blobStore(conn))).toBe("internal_error");
          } finally {
            conn.release();
          }
        }),
      ),
    SLOW,
  );

  test(
    "an fs store that cannot write or read fails loudly",
    () =>
      withDb((testDb) =>
        withTempDir(async (scratch) => {
          const file = join(scratch, "not-a-directory");
          writeFileSync(file, "");
          const state = await app(testDb, inDir(file));
          const conn = await state.db().sql.reserve();
          try {
            const blocked = BlobStore.of(state, StoreKind.Fs);
            expect(await code(() => blocked.put(conn, text("x")))).toBe("docs_blob_store_failed");
            const dir = join(scratch, "store");
            mkdirSync(dir);
            const store = BlobStore.Fs(dir);
            const sum = blobs.sha256(text("x"));
            const path = join(dir, ((sum[0] ?? 0) as number).toString(16).padStart(2, "0"), hex(sum));
            mkdirSync(path, { recursive: true });
            expect(await code(() => store.get(conn, sum))).toBe("docs_blob_store_failed");
            expect(await store.get(conn, blobs.sha256(text("y")))).toBeNull();
            expect(await BlobStore.Pg.get(conn, sum)).toBeNull();
          } finally {
            conn.release();
          }
        }),
      ),
    SLOW,
  );

  test(
    "the picker lists everyone people units and roles in order",
    () =>
      withDb((testDb) =>
        withKeycloak(async (kc) => {
          const state = await app(testDb, keycloak(kc.url));
          const conn = await state.db().sql.reserve();
          try {
            await newAcl(conn, [["role:ops", Level.View]]);
            const ada = await caller(state, ADA, ["docs:read", "Night-Shift", "ops"]);
            const found = async (q: PrincipalQuery) =>
              (await principals.list(state, ada, q)).items.map((p) => p.principal);
            const cases: [PrincipalQuery, string[]][] = [
              [defaultQuery(), everything()],
              [query("on", null), [group(ONCALL), "everyone", department(OPS)]],
              [query("ADA@", null), [personKey(ADA)]],
              [query("plat", null), [team(PLATFORM)]],
              [query("", "team,group"), ["everyone", team(PLATFORM), group(ONCALL)]],
              [query("", "role"), ["everyone", "role:docs:read", "role:night-shift", "role:ops"]],
              [query("ni", "role"), ["role:night-shift"]],
              [query("call", "group"), [group(ONCALL)]],
            ];
            for (const [q, want] of cases) {
              const label = `${q.q} ${q.kinds}`;
              expect({ label, got: await found(q) }).toEqual({ label, got: want });
            }
          } finally {
            conn.release();
          }
        }),
      ),
    SLOW,
  );

  test(
    "the picker pages through everything and refuses unknown kinds",
    () =>
      withDb((testDb) =>
        withKeycloak(async (kc) => {
          const state = await app(testDb, keycloak(kc.url));
          const ada = await caller(state, ADA, RW);
          const paged: string[] = [];
          let reads = 0;
          const next: PrincipalQuery = { ...defaultQuery(), limit: 3 };
          for (;;) {
            const page = await principals.list(state, ada, next);
            reads += 1;
            paged.push(...page.items.map((p) => p.principal));
            if (page.next_cursor === null) break;
            next.cursor = page.next_cursor;
          }
          expect([paged, reads]).toEqual([everything(), 4]);
          expect(await code(() => principals.list(state, ada, query("", "agent")))).toBe("docs_unknown_kind");
        }),
      ),
    SLOW,
  );

  test(
    "people resolve by address or id while active",
    () =>
      withDb(async (testDb) => {
        const state = await app(testDb, Config.default());
        const conn = await state.db().sql.reserve();
        try {
          const emails = [" ADA@example.org ", "gone@example.org", "nobody@example.org"];
          const found = await principals.resolve(conn, emails, [BOB, GONE, NOBODY]);
          expect(found).toEqual([
            [ADA, "ada@example.org"],
            [BOB, "bob@example.org"],
          ]);
          expect(await principals.resolve(conn, [], [])).toEqual([]);
          expect(await principals.visibleIds(conn, [GONE, CAROL, NOBODY])).toEqual([CAROL]);
        } finally {
          conn.release();
        }
      }),
    SLOW,
  );

  test(
    "the picker route needs an active reader",
    () =>
      withDb((testDb) =>
        withKeycloak(async (kc) => {
          const state = await app(testDb, keycloak(kc.url));
          const router = principals.routes(state);
          const listed = {
            items: [
              {
                principal: group(ONCALL),
                kind: "group",
                id: ONCALL,
                label: "On call",
                sublabel: null,
                avatar_url: null,
                member_count: null,
              },
            ],
            next_cursor: null,
          };
          const unread = OmzError.forbidden("docs:read");
          const cases: [Actor | null, Origin, number, unknown][] = [
            [user(ADA, RW), Origin.Direct, 200, listed],
            [user(ADA, RW), Origin.Agent, 200, listed],
            [user(CAROL, []), Origin.Direct, 403, bodyJson(unread)],
            [user(GONE, RW), Origin.Direct, 403, bodyJson(verifiedRequired())],
            [null, Origin.Direct, 403, bodyJson(verifiedRequired())],
          ];
          for (const [actor, origin, status, want] of cases) {
            const label = `${JSON.stringify(actor?.data ?? null)} ${origin}`;
            const got = await getPrincipals(router, actor, origin);
            expect({ label, got }).toEqual({ label, got: [status, want] });
          }
        }),
      ),
    SLOW,
  );

  // TS only: the picker and resolve read their query strings as axum's `Query<…>` after the caller (403 first).
  test(
    "the picker and resolve read their query as serde does after the caller",
    () =>
      withDb(async (testDb) => {
        const state = await app(testDb, Config.default());
        const ada = user(ADA, RW);
        type Got = [number, string | null, string | null];
        const refused: Got = [400, "bad_request", expect.any(String) as unknown as string];
        const cases: [Actor | null, string, Got][] = [
          [ada, "/api/v1/docs/principals?limit=1&limit=2", refused],
          [ada, "/api/v1/docs/principals?cursor=a&cursor=b", refused],
          [ada, "/api/v1/docs/principals?limit=x", refused],
          [ada, "/api/v1/docs/principals?limit=", refused],
          [ada, "/api/v1/docs/principals?limit=4294967296", refused],
          [ada, "/api/v1/docs/principals?limit=%2B1&q=Ada", [200, null, null]],
          [null, "/api/v1/docs/principals?limit=x", [403, "docs_verified_required", verifiedRequired().message]],
          [ada, "/api/v1/docs/resolve", [400, "bad_request", "add ?url=<link>"]],
          [null, "/api/v1/docs/resolve", [403, "docs_verified_required", verifiedRequired().message]],
        ];
        for (const [actor, uri, want] of cases) {
          expect({ uri, got: await getMessage(state, actor, uri) }).toEqual({ uri, got: want });
        }
      }),
    SLOW,
  );

  // serde_urlencoded refuses any repeated field of the struct.
  test(
    "a repeated query field is refused like serde",
    () =>
      withDb(async (testDb) => {
        const state = await app(testDb, Config.default());
        const ada = user(ADA, RW);
        const uris = [
          "/api/v1/docs/principals?q=a&q=b",
          "/api/v1/docs/principals?kinds=group&kinds=role",
          "/api/v1/docs/principals?q=a&q=b&limit=x",
          "/api/v1/docs/resolve?url=a&url=b",
        ];
        for (const uri of uris) {
          expect({ uri, got: await getMessage(state, ada, uri) }).toEqual({
            uri,
            got: [400, "bad_request", expect.any(String) as unknown as string],
          });
        }
      }),
    SLOW,
  );

  // TS only: an unfurl batch past its deadline drops its page reads.
  // Rust drops the future, which cancels the statement.
  // Here the signal cancels the query on the server and rejects the read at once.
  test(
    "an aborted page read cancels its query and rejects at once",
    () =>
      withDb(async (testDb) => {
        const state = await app(testDb, Config.default());
        const w = await world(state);
        const { ada } = await cast(state);
        const pool = state.db().sql;
        const waiting = async (): Promise<number> => {
          const [row] = await pool
            .unsafe(
              "SELECT count(*)::int4 FROM pg_stat_activity " +
                "WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%docs_acl_levels%'",
            )
            .values();
          return row?.[0] as number;
        };
        const until = async (want: number): Promise<boolean> => {
          for (let i = 0; i < 100; i += 1) {
            if ((await waiting()) === want) return true;
            await Bun.sleep(50);
          }
          return false;
        };
        const holder = await pool.reserve();
        try {
          await holder.unsafe("BEGIN");
          await holder.unsafe("LOCK TABLE omz.docs_pages IN ACCESS EXCLUSIVE MODE");
          const control = new AbortController();
          const reading = acl.page(state, ada, w.inherit, control.signal);
          const outcome = reading.then(
            () => "read",
            (error: unknown) => (error as { name?: string }).name ?? String(error),
          );
          expect(await until(1)).toBe(true);
          const began = performance.now();
          control.abort();
          expect(await outcome).toBe("AbortError");
          expect(performance.now() - began).toBeLessThan(1000);
          // The statement itself is gone while the lock is still held: the cancel reached the server.
          expect(await until(0)).toBe(true);
          const late = new AbortController();
          late.abort();
          const refused = await acl.page(state, ada, w.inherit, late.signal).then(
            () => "read",
            (error: unknown) => (error as { name?: string }).name,
          );
          expect(refused).toBe("AbortError");
        } finally {
          await holder.unsafe("ROLLBACK").catch(() => {});
          holder.release();
        }
        const open = new AbortController();
        const read = await acl.page(state, ada, w.inherit, open.signal);
        open.abort();
        expect([read.page_id, read.level]).toEqual([w.inherit, Level.View]);
        expect((await acl.page(state, ada, w.inherit)).level).toBe(Level.View);
      }),
    SLOW,
  );
});

async function newSpace(conn: Executor, key: string, list: string, owner: string | null): Promise<string> {
  const kind = key.startsWith("~") ? "personal" : "team";
  const [row] = await conn
    .unsafe(
      "INSERT INTO omz.docs_spaces (key, name, kind, acl_id, owner_id) VALUES ($1, $1, $2, $3, $4) RETURNING id",
      [key, kind, list, owner],
    )
    .values();
  return row?.[0] as string;
}

/** A page of `space` on the space's list, or on its own list `own`. */
async function newPage(conn: Executor, space: string, own: string | null): Promise<string> {
  const [row] = await conn
    .unsafe(
      "INSERT INTO omz.docs_pages (space_id, position, acl_id, own_acl) " +
        "SELECT s.id, 'a', coalesce($2, s.acl_id), $2 IS NOT NULL FROM omz.docs_spaces s WHERE s.id = $1 " +
        "RETURNING id",
      [space, own],
    )
    .values();
  return row?.[0] as string;
}

async function newAcl(conn: Executor, given: [string, Level][]): Promise<string> {
  return grants.newAcl(conn, given, null);
}

function grant(principal: string, kind: string, label: string, level: Level): Grant {
  const rest = principal.startsWith(kind) ? principal.slice(kind.length) : null;
  return {
    principal,
    kind,
    value: rest !== null && rest.startsWith(":") ? rest.slice(1) : null,
    label,
    level,
    person: null,
    member_count: null,
  };
}

function adaGrantOf(): Grant {
  const ada: Person = { id: ADA, email: "ada@example.org", name: "Ada", avatar_url: null };
  return { ...grant(personKey(ADA), "person", "Ada", Level.Admin), person: ada };
}

function ops(gone: boolean | null): Grant {
  const out: Grant = { ...grant(department(OPS), "department", "Operations", Level.Comment), member_count: 0 };
  if (gone !== null) out.gone = gone;
  return out;
}

function everyone(level: Level): Grant {
  return { ...grant("everyone", "everyone", "Everyone", level), member_count: 5 };
}

/**
 * ENG: everyone view, Bob admin.
 * It holds a page on its list, one on its own list (Ada edit) and one in the trash.
 * ARCH is archived, everyone edit. HID is hidden and DEL deleted, both everyone view.
 * RESTR is Bob view; its one page is on its own list (Carol view).
 * ARCH, HID, DEL and Ada's personal space hold one page each.
 */
interface World {
  eng: string;
  eng_acl: string;
  ada_acl: string;
  inherit: string;
  restricted: string;
  trashed: string;
  archived: string;
  personal: string;
  hidden: string;
  deleted: string;
  shy: string;
  arch: string;
  arch_acl: string;
}

async function exec(conn: Executor, sql: string, id: string): Promise<void> {
  await conn.unsafe(sql, [id]);
}

async function spacePage(
  conn: Executor,
  key: string,
  given: [string, Level][],
  owner: string | null,
): Promise<[string, string, string]> {
  const list = await newAcl(conn, given);
  const space = await newSpace(conn, key, list, owner);
  const page = await newPage(conn, space, null);
  return [space, list, page];
}

/** Ada's personal space, HID, DEL and RESTR, one page each. */
async function elsewhere(conn: Executor): Promise<[string, string, string, string]> {
  const view: [string, Level][] = [["everyone", Level.View]];
  const mine: [string, Level][] = [[personKey(ADA), Level.Admin]];
  const [, , personal] = await spacePage(conn, "~ada", mine, ADA);
  const [hid, , hidden] = await spacePage(conn, "HID", view, null);
  await exec(conn, "UPDATE omz.docs_spaces SET hidden_at = now() WHERE id = $1", hid);
  const [del, , deleted] = await spacePage(conn, "DEL", view, null);
  await exec(conn, "UPDATE omz.docs_spaces SET deleted_at = now() WHERE id = $1", del);
  const restrAcl = await newAcl(conn, [[personKey(BOB), Level.View]]);
  const restr = await newSpace(conn, "RESTR", restrAcl, null);
  const carolAcl = await newAcl(conn, [[personKey(CAROL), Level.View]]);
  const shy = await newPage(conn, restr, carolAcl);
  return [personal, hidden, deleted, shy];
}

async function world(state: AppState): Promise<World> {
  const conn = await state.db().sql.reserve();
  try {
    const view: [string, Level][] = [["everyone", Level.View]];
    const engGrants: [string, Level][] = [view[0] as [string, Level], [personKey(BOB), Level.Admin]];
    const [eng, engAcl, inherit] = await spacePage(conn, "ENG", engGrants, null);
    const adaAcl = await newAcl(conn, [[personKey(ADA), Level.Edit]]);
    const restricted = await newPage(conn, eng, adaAcl);
    const trashed = await newPage(conn, eng, null);
    await exec(conn, "UPDATE omz.docs_pages SET deleted_at = now(), trash_root = id WHERE id = $1", trashed);
    const edit: [string, Level][] = [["everyone", Level.Edit]];
    const [arch, archAcl, archived] = await spacePage(conn, "ARCH", edit, null);
    await exec(conn, "UPDATE omz.docs_spaces SET archived_at = now() WHERE id = $1", arch);
    const [personal, hidden, deleted, shy] = await elsewhere(conn);
    return {
      eng,
      eng_acl: engAcl,
      ada_acl: adaAcl,
      inherit,
      restricted,
      trashed,
      archived,
      personal,
      hidden,
      deleted,
      shy,
      arch,
      arch_acl: archAcl,
    };
  } finally {
    conn.release();
  }
}

interface Cast {
  ada: Caller;
  bob: Caller;
  carol: Caller;
  root: Caller;
}

async function cast(state: AppState): Promise<Cast> {
  return {
    ada: await caller(state, ADA, RW),
    bob: await caller(state, BOB, RW),
    carol: await caller(state, CAROL, RW),
    root: await caller(state, ROOT, ["admin"]),
  };
}

type Seen = Res<[Level, boolean, boolean]>;

function seen(access: () => Promise<PageAccess>): Promise<Seen> {
  return body(async (): Promise<[Level, boolean, boolean]> => {
    const a = await access();
    return [a.level, a.break_glass, a.sees_all];
  });
}

type SpaceSeen = Res<[Level | null, boolean]>;

/** A transaction that gives up on a row lock after 200 ms, rolled back at the end. */
function impatient<T>(state: AppState, run: (tx: Tx) => Promise<T>): Promise<T> {
  return rolledBack(
    (inner) => state.db().sql.begin(inner) as Promise<unknown>,
    async (tx) => {
      await tx.unsafe("SET LOCAL lock_timeout = '200ms'");
      return run(tx);
    },
  );
}

function canChange(state: AppState, list: string): Promise<boolean> {
  return impatient(state, (tx) => isOk(() => acl.holdForChange(tx, list)));
}

function canHold(state: AppState, list: string): Promise<boolean> {
  return impatient(state, (tx) => isOk(() => acl.holdAcls(tx, [list])));
}

function canShareRow(state: AppState, page: string): Promise<boolean> {
  return impatient(state, (tx) =>
    isOk(() => tx.unsafe("SELECT 1 FROM omz.docs_pages WHERE id = $1 FOR SHARE", [page])),
  );
}

function forbidden(permission: string): Res<null> {
  return Err(OmzError.forbidden(permission));
}

function settingsOf(timeout: string, isolation: string, readOnly: string): string[] {
  return [timeout, isolation, readOnly];
}

function bodyJson(error: OmzError): unknown {
  return JSON.parse(JSON.stringify(error.body()));
}

/** The error code of what `run` throws, or `ok`. */
async function code(run: () => unknown): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (error) {
    return OmzError.from(error).body().error.code;
  }
}

async function newKey(conn: Executor, owner: string): Promise<string> {
  const id = newId();
  await conn.unsafe(
    "INSERT INTO omz.access_api_keys (id, token_hash, owner, name, scopes) VALUES ($1, $2, $3, 'k', $4)",
    [id, Buffer.from(uuidSimple(id), "hex"), owner, [...RW]] as never,
  );
  return id;
}

/** Ada through a stored API key, as an agent. */
async function adaAgent(state: AppState, conn: Executor): Promise<[string, Caller]> {
  const keyId = await newKey(conn, ADA);
  const key = apiKey(keyId, ADA, RW);
  const agent = await Caller.resolve(state, key, Origin.Agent);
  return [keyId, agent];
}

async function fileRow(conn: Executor, id: string): Promise<unknown[] | undefined> {
  const [row] = await conn
    .unsafe("SELECT person_id, api_key_id, via_agent, store FROM omz.docs_files WHERE id = $1", [id])
    .values();
  return row;
}

function inDir(dir: string): Config {
  const cfg = Config.default();
  cfg.dataDir = dir;
  return cfg;
}

/** A temporary directory, removed afterwards (`tempfile::tempdir`). */
async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "omz-docs-db-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A loaded file with its bytes as plain `Uint8Array`s. */
function loadedOf(found: [BlobFile, Uint8Array] | null): [BlobFile, Uint8Array] | null {
  if (found === null) return null;
  const [file, bytes] = found;
  return [{ ...file, sha256: u8(file.sha256) }, u8(bytes)];
}

function defaultQuery(): PrincipalQuery {
  return PrincipalQuery.default();
}

function query(q: string, kinds: string | null): PrincipalQuery {
  return { ...defaultQuery(), q, kinds };
}

/**
 * Every principal the default picker lists, in its order: everyone, people, departments with people, teams,
 * groups, empty departments.
 */
function everything(): string[] {
  return [
    "everyone",
    personKey(ADA),
    personKey(BOB),
    personKey(CAROL),
    personKey(LOST),
    personKey(ROOT),
    department(ENG),
    team(PLATFORM),
    group(ONCALL),
    department(OPS),
  ];
}

/**
 * The status, `error.code` and `error.message` of `uri` on the picker and resolve routes.
 * A null `actor` is anonymous. Code and message are null on success.
 */
async function getMessage(
  state: AppState,
  actor: Actor | null,
  uri: string,
): Promise<[number, string | null, string | null]> {
  const outer = new Hono<OmzEnv>();
  outer.use("*", async (c, next) => {
    if (actor !== null) c.set("actor", actor);
    await next();
  });
  outer.route("/", principals.routes(state));
  outer.route("/", resolveRoutes(state));
  outer.onError(onError);
  const response = await outer.request(uri);
  const v = (await response.json()) as { error?: { code?: string; message?: string } };
  return [response.status, v.error?.code ?? null, v.error?.message ?? null];
}

/** The picker's answer to `actor`. A null actor is anonymous. An agent `origin` marks the request as an MCP call. */
async function getPrincipals(router: Hono<OmzEnv>, actor: Actor | null, origin: Origin): Promise<[number, unknown]> {
  const outer = new Hono<OmzEnv>();
  outer.use("*", async (c, next) => {
    if (actor !== null) c.set("actor", actor);
    if (origin === Origin.Agent) (c.set as (key: string, value: unknown) => void)("agentCall", true);
    await next();
  });
  outer.route("/", router);
  outer.onError(onError);
  const response = await outer.request("/api/v1/docs/principals?q=call&kinds=group");
  return [response.status, await response.json()];
}
