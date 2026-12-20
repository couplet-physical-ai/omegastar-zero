//! Test helpers create a disposable database beside `OMZ_TEST_DATABASE_URL` and build state with selected modules.
//! They expose module routes behind authentication and error handling for `app.request()`.

import { heapStats } from "bun:jsc";

import { Hono, type MiddlewareHandler } from "hono";
import postgres from "postgres";

import { compose, routeTree, takePeer } from "../server/compose.ts";
import { jsonRejections } from "../server/rejections.ts";

import { Actor } from "./actor.ts";
import { type Authenticator, setupAuthenticator } from "./auth.ts";
import { Config } from "./config.ts";
import { Db } from "./db.ts";
import { OmzError } from "./error.ts";
import type { OmzEnv } from "./hono.ts";
import { uuidSimple, newId } from "./ids.ts";
import type { ModuleSpec } from "./module.ts";
import { emptyOpenApi } from "./openapi.ts";
import { AppState } from "./state.ts";

/// Ends sessions matching `where`, with `$1` bound to `value`, when the test role may terminate them.
/// Targets its own sessions and member-role sessions such as [`TempRole`]. It waits up to 5 seconds for exit.
/// Autovacuum workers have no role. `DROP DATABASE` signals them.
async function endSessions(admin: postgres.Sql, where: string, value: string): Promise<void> {
  await admin.unsafe(
    "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity " +
      `WHERE ${where} AND pid <> pg_backend_pid() AND pg_has_role(current_user, usesysid, 'USAGE')`,
    [value],
  );
}

/// Options of [`TempDb.create`].
export interface TempDbOptions {
  /// The template database (see [`TempDb.create`]).
  template?: string | null;
  /// `ENCODING`, e.g. `SQL_ASCII` (with `template: "template0"`).
  encoding?: string;
  /// `LC_COLLATE`, e.g. `C`.
  lcCollate?: string;
  /// `LC_CTYPE`, e.g. `C`.
  lcCtype?: string;
  /// The owner: a [`TempRole`]'s name. Drop the database before the role.
  owner?: string;
  /// An exact database name instead of `omz_t_<id>`. Rust tests use fixed names.
  /// The name must be plain; creation fails when a database of that name already exists.
  name?: string;
}

/// Refuses a setting value with anything but plain characters.
function plainSetting(option: string, value: string | undefined): void {
  if (value !== undefined && !/^[A-Za-z0-9_.@-]+$/.test(value)) {
    throw new Error(`TempDb: ${option} must be a plain setting value, got ${JSON.stringify(value)}`);
  }
}

const PLAIN_NAME = /^[a-z_][a-z0-9_]*$/;

/// A database of its own for one test, created next to `OMZ_TEST_DATABASE_URL` and dropped by [`TempDb.drop`].
export class TempDb {
  private constructor(
    private readonly admin: postgres.Sql,
    readonly name: string,
    readonly url: string,
  ) {}

  /// Returns `null` when `OMZ_TEST_DATABASE_URL` is unset. The helper writes a skip note to stderr.
  /// For `template`, `undefined` uses `OMZ_TEST_DB_TEMPLATE` when set.
  /// A template may hold extensions such as pgvector owned by the test role.
  /// `null` creates from the server's default template. A name selects the named template.
  static async create(options: TempDbOptions = {}): Promise<TempDb | null> {
    const base = process.env["OMZ_TEST_DATABASE_URL"];
    if (base === undefined || base === "") {
      process.stderr.write("skipped: OMZ_TEST_DATABASE_URL is not set\n");
      return null;
    }
    const fromEnv = process.env["OMZ_TEST_DB_TEMPLATE"];
    const template = options.template === undefined ? (fromEnv === "" ? undefined : fromEnv) : options.template;
    if (typeof template === "string" && !PLAIN_NAME.test(template)) {
      throw new Error(`TempDb: the template must be a plain database name, got ${JSON.stringify(template)}`);
    }
    if (options.name !== undefined && !PLAIN_NAME.test(options.name)) {
      throw new Error(`TempDb: the name must be a plain database name, got ${JSON.stringify(options.name)}`);
    }
    if (options.owner !== undefined && !PLAIN_NAME.test(options.owner)) {
      throw new Error(`TempDb: the owner must be a plain role name, got ${JSON.stringify(options.owner)}`);
    }
    plainSetting("encoding", options.encoding);
    plainSetting("lcCollate", options.lcCollate);
    plainSetting("lcCtype", options.lcCtype);
    const name = options.name ?? `omz_t_${uuidSimple(newId())}`;
    const admin = postgres(base, { max: 1, onnotice: () => {}, connect_timeout: 10 });
    // DDL takes no bind parameters: postgres.js quotes every name with `admin(name)`. PostgreSQL takes a quoted
    // name for a setting value as it takes a string (`ENCODING "SQL_ASCII"`).
    const { owner, encoding, lcCollate, lcCtype } = options;
    const clauses = [
      owner === undefined ? admin`` : admin` OWNER ${admin(owner)}`,
      typeof template === "string" ? admin` TEMPLATE ${admin(template)}` : admin``,
      encoding === undefined ? admin`` : admin` ENCODING ${admin(encoding)}`,
      lcCollate === undefined ? admin`` : admin` LC_COLLATE ${admin(lcCollate)}`,
      lcCtype === undefined ? admin`` : admin` LC_CTYPE ${admin(lcCtype)}`,
    ] as const;
    try {
      // An existing database of that name is an error (42P04), never reused.
      await admin`CREATE DATABASE ${admin(name)}${clauses[0]}${clauses[1]}${clauses[2]}${clauses[3]}${clauses[4]}`;
    } catch (error) {
      await admin.end({ timeout: 5 });
      throw error;
    }
    const url = new URL(base);
    url.pathname = `/${name}`;
    return new TempDb(admin, name, url.toString());
  }

  /// Connects a [`Db`] to this database.
  connect(): Promise<Db> {
    return Db.connect(this.url);
  }

  /// End the test role's sessions first.
  /// Plain `DROP DATABASE` signals autovacuum workers and waits for them to exit.
  /// `WITH (FORCE)` requires superuser or `pg_signal_backend` membership to terminate autovacuum workers.
  /// Retry for several seconds while terminated sessions exit.
  async drop(): Promise<void> {
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await endSessions(this.admin, "datname = $1", this.name);
          await this.admin`DROP DATABASE IF EXISTS ${this.admin(this.name)}`;
          return;
        } catch (error) {
          if (attempt >= 50) throw error;
          await Bun.sleep(100);
        }
      }
    } finally {
      await this.admin.end({ timeout: 5 });
    }
  }
}

/// A module spec with no routes, migrations or operations, for tests.
export function spec(id: string, defaultEnabled: boolean): ModuleSpec {
  return {
    id,
    name: id,
    defaultEnabled,
    migrations: null,
    routes: () => new Hono<OmzEnv>(),
    openapi: emptyOpenApi,
  };
}

/// `AppState::new(config, specs, authenticator)` with test defaults.
export function testState(
  specs: ModuleSpec[],
  options: { config?: Config; authenticator?: Authenticator } = {},
): AppState {
  return new AppState(options.config ?? Config.default(), specs, options.authenticator ?? setupAuthenticator);
}

/// The JS heap in bytes after pending callbacks ran and a full collection.
async function settledHeap(): Promise<number> {
  await Bun.sleep(20);
  Bun.gc(true);
  await Bun.sleep(0);
  Bun.gc(true);
  return heapStats().heapSize;
}

/// Bytes of JS heap that each call of `work` keeps: the slope of the heap over `count` calls.
/// `warm` calls fill pools and caches first.
/// The heap is read after a full collection at `count / 2` calls and again at `count`.
/// One-time costs fall in the first half, so the difference shows only what each call keeps.
/// A request whose objects stay reachable keeps kilobytes; one that keeps nothing measures a few bytes either way.
export async function heapPerCall(work: (i: number) => Promise<unknown>, count: number, warm = Math.ceil(count / 4)): Promise<number> {
  const half = Math.floor(count / 2);
  for (let i = 0; i < warm + half; i += 1) await work(i);
  const before = await settledHeap();
  for (let i = warm + half; i < warm + count; i += 1) await work(i);
  return ((await settledHeap()) - before) / (count - half);
}

/// An authenticator that makes every request the given actor.
export function fixedAuthenticator(actor: Actor): Authenticator {
  return () => Promise.resolve(actor);
}

/// Composes routes from `specs`, or every module in `state`, using the server's `matchit` path-first matching.
/// Each path runs only its own handlers. Unsupported methods return 405 with `Allow`, matching axum.
/// Unknown paths return the route-not-found 404. JSON rejections and the state's authenticator run before handlers.
/// The app omits the module gate, version stamp, health route, and web app.
/// Use `router(state)` from `server/src/server` for the complete server.
export function moduleApp(state: AppState, specs?: ModuleSpec[]): Hono<OmzEnv> {
  const owners = (specs ?? state.modules().map((m) => m.spec)).map((one) => ({
    app: one.routes(state),
    gate: undefined,
  }));
  const authenticate: MiddlewareHandler<OmzEnv> = async (c, next) => {
    c.set("actor", await state.authenticator()(state, c.req.raw.headers));
    await next();
  };
  return compose(routeTree(owners), () => OmzError.notFound("route").toResponse(), [
    takePeer,
    jsonRejections,
    authenticate,
  ]);
}

/// A login role of its own for one test, created with `OMZ_TEST_DATABASE_URL`'s role (which needs CREATEROLE)
/// and dropped by [`TempRole.drop`]. The creating role is granted membership, so it can end the role's sessions.
export class TempRole {
  private constructor(
    private readonly admin: postgres.Sql,
    readonly name: string,
    readonly password: string,
  ) {}

  /// Returns `null` when `OMZ_TEST_DATABASE_URL` is unset. The helper writes a skip note to stderr.
  static async create(): Promise<TempRole | null> {
    const base = process.env["OMZ_TEST_DATABASE_URL"];
    if (base === undefined || base === "") {
      process.stderr.write("skipped: OMZ_TEST_DATABASE_URL is not set\n");
      return null;
    }
    const admin = postgres(base, { max: 1, onnotice: () => {}, connect_timeout: 10 });
    const name = `omz_r_${uuidSimple(newId())}`;
    const password = uuidSimple(newId());
    // DDL takes no bind parameters, so PostgreSQL's own format() quotes the name (%I) and the password (%L).
    const [statement] = await admin<{ q: string }[]>`
      SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', ${name}::text, ${password}::text) AS q`;
    await admin.unsafe(statement!.q);
    await admin`GRANT ${admin(name)} TO current_user`;
    return new TempRole(admin, name, password);
  }

  /// `OMZ_TEST_DATABASE_URL` signed in as this role, on `database` (default: the URL's own).
  url(database?: string): string {
    const url = new URL(process.env["OMZ_TEST_DATABASE_URL"] ?? "");
    url.username = this.name;
    url.password = this.password;
    if (database !== undefined) url.pathname = `/${database}`;
    return url.toString();
  }

  /// Ends the role's sessions and drops its `omz_t_…` test databases.
  /// It also drops objects owned in the current database and removes the role.
  /// Retries for several seconds while terminated sessions exit.
  async drop(): Promise<void> {
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await endSessions(this.admin, "usename = $1", this.name);
          // Test databases it owns go first (a [`TempDb`] dropped later is then a no-op).
          const owned = await this.admin.unsafe<{ datname: string }[]>(
            "SELECT datname FROM pg_database WHERE datdba = $1::regrole AND datname LIKE 'omz\\_t\\_%'",
            [this.name],
          );
          for (const { datname } of owned) {
            await endSessions(this.admin, "datname = $1", datname);
            await this.admin`DROP DATABASE IF EXISTS ${this.admin(datname)}`;
          }
          await this.admin`DROP OWNED BY ${this.admin(this.name)}`;
          await this.admin`DROP ROLE IF EXISTS ${this.admin(this.name)}`;
          return;
        } catch (error) {
          if (attempt >= 50) throw error;
          await Bun.sleep(100);
        }
      }
    } finally {
      await this.admin.end({ timeout: 5 });
    }
  }
}
