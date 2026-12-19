//! Test helpers for every module: a throwaway database next to `OMZ_TEST_DATABASE_URL`, a state with
//! chosen modules, and a module's routes behind the auth layer and error handler, ready for `app.request()`.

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

/// Ends the sessions matching `where` (with `$1` = `value`) that the test role may end: its own and those of
/// roles it is a member of (such as a [`TempRole`]), waiting up to 5 s for each to exit. Autovacuum workers have
/// no role and are left to `DROP DATABASE`, which signals them itself.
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
  /// An exact database name instead of `omz_t_<id>` (a fixed name a test needs, as the Rust test had it). A plain
  /// name; creating it fails when a database of that name already exists.
  name?: string;
}

/// A quoted SQL string literal of a setting value made only of safe characters.
function settingLiteral(option: string, value: string): string {
  if (!/^[A-Za-z0-9_.@-]+$/.test(value)) {
    throw new Error(`TempDb: ${option} must be a plain setting value, got ${JSON.stringify(value)}`);
  }
  return `'${value}'`;
}

const PLAIN_NAME = /^[a-z_][a-z0-9_]*$/;

/// A database of its own for one test, created next to `OMZ_TEST_DATABASE_URL` and dropped by [`TempDb.drop`].
export class TempDb {
  private constructor(
    private readonly admin: postgres.Sql,
    readonly name: string,
    readonly url: string,
  ) {}

  /// `null` (and a note on stderr) when `OMZ_TEST_DATABASE_URL` is unset: the test returns early.
  /// `template`: `undefined` takes `OMZ_TEST_DB_TEMPLATE` when it is set (e.g. a template holding an extension
  /// such as pgvector, owned by the test role), `null` creates from the server's default template, a name uses
  /// that template.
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
    const name = options.name ?? `omz_t_${uuidSimple(newId())}`;
    const clauses = [
      options.owner === undefined ? "" : ` OWNER ${options.owner}`,
      typeof template === "string" ? ` TEMPLATE ${template}` : "",
      options.encoding === undefined ? "" : ` ENCODING ${settingLiteral("encoding", options.encoding)}`,
      options.lcCollate === undefined ? "" : ` LC_COLLATE ${settingLiteral("lcCollate", options.lcCollate)}`,
      options.lcCtype === undefined ? "" : ` LC_CTYPE ${settingLiteral("lcCtype", options.lcCtype)}`,
    ];
    const admin = postgres(base, { max: 1, onnotice: () => {}, connect_timeout: 10 });
    try {
      // An existing database of that name is an error (42P04), never reused.
      await admin.unsafe(`CREATE DATABASE ${name}${clauses.join("")}`);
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

  /// Drops the database: ends the test role's own sessions in it, then a plain `DROP DATABASE`, which signals
  /// an autovacuum worker in it and waits for it. (`WITH (FORCE)` refuses with "permission denied to terminate
  /// process" when an autovacuum worker is there and the role is neither superuser nor in `pg_signal_backend`.)
  /// Retries for a few seconds while ended sessions are still exiting.
  async drop(): Promise<void> {
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await endSessions(this.admin, "datname = $1", this.name);
          await this.admin.unsafe(`DROP DATABASE IF EXISTS ${this.name}`);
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

/// An authenticator that makes every request the given actor.
export function fixedAuthenticator(actor: Actor): Authenticator {
  return () => Promise.resolve(actor);
}

/// The routes of `specs` (default: every module of the state) composed as the server composes them (matchit
/// path-first matching, axum's 405 with `Allow`, each path running only its own handlers), behind the JSON
/// rejections and the state's authenticator; paths no route matches answer 404 `route not found`. Without the
/// server's module gate, version stamp, health or web app. Use `router(state)` from `server/src/server` for the
/// full server.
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

  /// `null` (and a note on stderr) when `OMZ_TEST_DATABASE_URL` is unset: the test returns early.
  static async create(): Promise<TempRole | null> {
    const base = process.env["OMZ_TEST_DATABASE_URL"];
    if (base === undefined || base === "") {
      process.stderr.write("skipped: OMZ_TEST_DATABASE_URL is not set\n");
      return null;
    }
    const admin = postgres(base, { max: 1, onnotice: () => {}, connect_timeout: 10 });
    const name = `omz_r_${uuidSimple(newId())}`;
    const password = uuidSimple(newId());
    await admin.unsafe(`CREATE ROLE ${name} LOGIN PASSWORD '${password}'`);
    await admin.unsafe(`GRANT ${name} TO current_user`);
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

  /// Ends the role's sessions, drops the test databases it owns (`omz_t_…`), what it owns in the current database
  /// and the role itself; retries for a few seconds while ended sessions are still exiting.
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
            await this.admin.unsafe(`DROP DATABASE IF EXISTS ${datname}`);
          }
          await this.admin.unsafe(`DROP OWNED BY ${this.name}`);
          await this.admin.unsafe(`DROP ROLE IF EXISTS ${this.name}`);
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
