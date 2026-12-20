//! Engines are built-in module programs that run alongside the server.
//! Tasks is one example.
//! Each engine has its own database, `<server database>_<module id>`, owned by its own role.
//! Its secrets live with the service modules' secrets.
//! The `services.*` admin operations (`logs`, `backup`, `restore`) reach engines by module id, as they do installed
//! service modules.
//!
//! Engines and installed image modules run the same way:
//! a `ServiceSpec` started with `serve` on the server's runtime backend, K3s,
//! and reached at the address that `address` answers.
//!
//! How a module implements and registers an engine:
//! `impl Engine for …` and `engines::register(&ENGINE)` go in its `start` function:
//!
//! ```ts
//! import type { AppState } from "../../core/index.ts";
//! import { Policy, Runtime } from "../../lib/runtime/index.ts";
//! import { engines } from "../services/index.ts";
//!
//! export class TasksEngine implements engines.Engine {
//!   id(): string { return "tasks"; }
//!   async stop(state: AppState): Promise<void> { … }
//!   async start(state: AppState, opts?: { signal?: AbortSignal }): Promise<void> { … }  // Starts the engine again and waits for the service to answer; `signal` can abort the wait.
//!   async logs(state: AppState, lines: number, opts?: { signal?: AbortSignal }): Promise<string> { … }  // Abort stops reading.
//!   // Add this method only when engine data lives outside server PostgreSQL (Rust `fn own_backup`).
//!   // ownBackup(): engines.OwnBackup | null { return this; }  // Implement backup(state, file) and restore(state, file).
//! }
//! export const ENGINE = new TasksEngine();
//!
//! export function start(state: AppState): void {
//!   engines.register(ENGINE);                                       // a second register of "tasks" replaces it
//!   void watch(state);
//! }
//!
//! async function watch(state: AppState): Promise<void> {
//!   for (;;) {
//!     let error: unknown = null;
//!     try {
//!       await tick(state);   // engines.provisionDatabase, engines.databaseTls, db.nodePostgresUrl(server, tls, CA_FILE),
//!                            // engines.serve(Runtime.fromConfig(state.config()), spec, Policy.IfChanged)
//!     } catch (caught) {
//!       error = caught;
//!     }
//!     engines.notePass("tasks", error);                             // null/undefined = the pass worked
//!     await sleep(…);
//!   }
//! }
//! // Status: `problem: engines.problem("tasks")` (an EngineProblem, or null when the last pass worked).
//! ```
//!
//! Rust `Option` maps to `T | null`.
//!
//! Rust `Result` errors are thrown as `OmzError` or `RuntimeError`.
//! `serve` and `address` can throw `RuntimeError`.
//!
//! `EngineDatabase` is a class. Its `Debug` output hides the password.
//! Its methods are `url` and `nodePostgresUrl`. They match `engineDatabaseUrl` and `engineDatabaseNodePostgresUrl`.
//!
//! `EngineTls` is a plain discriminated union with free functions such as `engineTls<Method>`.
//! Its value also groups helpers: `Off`, `of(…)`, and `nodePostgres(tls, file)`.

import { readFile } from "node:fs/promises";

import {
  type AppState,
  OmzError,
  one,
  type PgConnectOptions,
  parsePgUrl,
  query,
  type SocketAddr,
  type Sql,
} from "../../core/index.ts";
import {
  Applied,
  type Backend,
  type Endpoint,
  type Policy,
  type Rollout,
  RuntimeError,
  type ServiceSpec,
} from "../../lib/runtime/index.ts";
import { roleName, serverUrl } from "./database.ts";
import { isModuleId } from "./manifest.ts";
import * as store from "./store.ts";

/** The secret holding the password of an engine's database role. */
export const DATABASE_PASSWORD = "DATABASE_PASSWORD";

/** What an engine's methods return (Rust's boxed future): a promise that rejects with the error. */
export type EngineFuture<T> = Promise<T>;

/** Options of an engine call: `signal` aborts it, standing for the dropped Rust future. */
export interface EngineCallOptions {
  signal?: AbortSignal;
}

/** A built-in module's engine, as the admin operations see it. */
export interface Engine {
  /** The module id, also the name of its secrets and the suffix of its database. */
  id(): string;
  /** Stops the engine and keeps its data. */
  stop(state: AppState): EngineFuture<void>;
  /**
   * Starts the engine again and waits until it answers.
   * Optional `opts.signal` aborts the wait when the caller's future would have been dropped in Rust.
   * Engines that ignore the signal remain correct.
   */
  start(state: AppState, opts?: EngineCallOptions): EngineFuture<void>;
  /**
   * Returns the last `lines` lines the engine wrote.
   * Optional `opts.signal` comes from the `services.logs` request and aborts when the client disconnects.
   * Axum dropped the handler future on disconnect.
   * On abort, an engine should stop reading, kill a child process, and reject with `signal.reason`.
   * Engines that ignore the signal remain correct; the caller stops waiting.
   */
  logs(state: AppState, lines: number, opts?: EngineCallOptions): EngineFuture<string>;
  /**
   * How the engine backs up data it keeps outside the server's PostgreSQL; absent, `null` or `undefined`,
   * the default, means its data is its own database there, which `services.backup` dumps.
   * Read it through `engineOwnBackup(engine)`.
   */
  ownBackup?(): OwnBackup | null | undefined;
}

/**
 * Backup and restore of an engine's data that the server's PostgreSQL does not hold, such as a database
 * of another kind inside the engine's own service.
 */
export interface OwnBackup {
  /** The directory for this engine's backups when it is not `<data_dir>/backups/<id>`, such as a data disk. */
  dir?(state: AppState): Promise<string | null>;
  /** Writes a backup of every piece of the engine's data to the new file `file`; the engine keeps running. */
  backup(state: AppState, file: string): EngineFuture<void>;
  /**
   * Replaces the engine's data with the backup in `file`, which `OwnBackup.backup` wrote, and leaves
   * the engine running.
   */
  restore(state: AppState, file: string): EngineFuture<void>;
}

/** `engine.own_backup()` with the trait's default: `null` unless the engine backs up its own data. */
export function engineOwnBackup(engine: Engine): OwnBackup | null {
  return engine.ownBackup?.() ?? null;
}

const ENGINES: Engine[] = [];

/** Makes `engine` known to the admin operations; a second engine with the same id replaces the first. */
export function register(engine: Engine): void {
  const id = engine.id();
  for (let i = ENGINES.length - 1; i >= 0; i -= 1) {
    if (ENGINES[i]?.id() === id) ENGINES.splice(i, 1);
  }
  ENGINES.push(engine);
}

/** Every registered engine. */
export function all(): readonly Engine[] {
  return ENGINES;
}

/** The engine of module `id`, when one is registered. */
export function find(id: string): Engine | null {
  return ENGINES.find((engine) => engine.id() === id) ?? null;
}

/** Why each engine is not running, by module id: the error of its last pass, until a pass succeeds. */
const PROBLEMS: [string, EngineProblem][] = [];

/** What kept an engine from running on its last pass, such as a database user without `CREATEROLE`. */
export interface EngineProblem {
  /** The error code, such as `engine_database_unavailable`. */
  code: string;
  message: string;
  /** What an admin does about it. */
  hint: string;
}

/**
 * Keeps how the last pass of `id`'s engine ended, for its status: the error, or nothing once it worked.
 * Rust takes the pass's `Result`; here pass what the pass threw, or nothing (`undefined` or `null`) when it
 * worked. Anything thrown that is not an `OmzError` is read as `OmzError.from` reads it (database errors keep
 * their mapping, the rest is `internal_error`), as Rust's `?` turned it into `omz_core::Error`.
 */
export function notePass(id: string, error?: unknown): void {
  for (let i = PROBLEMS.length - 1; i >= 0; i -= 1) {
    if (PROBLEMS[i]?.[0] === id) PROBLEMS.splice(i, 1);
  }
  if (error !== undefined && error !== null) {
    const detail = OmzError.from(error).body().error;
    PROBLEMS.push([id, { code: detail.code, message: detail.message, hint: detail.hint }]);
  }
}

/** Why `id`'s engine did not run on its last pass; `null` when it ran or has not tried. */
export function problem(id: string): EngineProblem | null {
  const found = PROBLEMS.find(([known]) => known === id);
  return found === undefined ? null : { ...found[1] };
}

/**
 * Starts `spec` on `runtime` unless `policy` keeps what runs, and answers where its port named `http` answers.
 * Rejects with the runtime's `RuntimeError`.
 */
/// In Rust, an engine's admin handler awaited this inline, so a client disconnect dropped the work.
/// Pass `c.req.raw.signal` so the runtime commands stop with the request.
export async function serve(
  runtime: Backend,
  spec: ServiceSpec,
  policy: Policy,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<SocketAddr> {
  const applied = await runtime.ensure(spec, policy, options);
  // A changed spec that replaces the pod: until the new one alone runs, the old one still answers the engine's health
  // check, then goes away. So the caller's check waits for the new pod.
  // A surge rollout keeps the old pod serving until the new one is ready, so the address is good at once.
  if (applied === Applied.Created && spec.rollout !== "surge" && hasRollout(runtime)) {
    await rolledOut(runtime, spec.name, options.signal);
  }
  return await address(runtime, spec, options);
}

/// A runtime that can tell where a rollout stands: K3s.
interface WithRollout {
  rollout(name: string, options?: { signal?: AbortSignal | undefined }): Promise<Rollout>;
}

function hasRollout(runtime: Backend): runtime is Backend & WithRollout {
  return typeof (runtime as Partial<WithRollout>).rollout === "function";
}

/// How long [`serve`] waits for a rollout, and how often it looks.
export const ROLLOUT_WAIT = { limitMs: 15 * 60_000, everyMs: 1000 };

/// Waits until `name`'s rollout stops waiting (its new pods alone run, or they cannot start) or the limit passes.
/// The caller's health check then has the last word.
async function rolledOut(runtime: WithRollout, name: string, signal: AbortSignal | undefined): Promise<void> {
  const deadline = Date.now() + ROLLOUT_WAIT.limitMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    let settled = false;
    try {
      settled = (await runtime.rollout(name, { signal })).kind !== "Waiting";
    } catch (error) {
      if (signal?.aborted === true) throw error;
    }
    if (settled) return;
    await Bun.sleep(ROLLOUT_WAIT.everyMs);
  }
}

/** Where the daemon reaches `spec`'s port named `http`; on K3s this creates or updates its Service. */
export async function address(
  runtime: Backend,
  spec: ServiceSpec,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<SocketAddr> {
  const endpoints = await runtime.endpoints(spec, options);
  const addr = httpAddr(endpoints);
  if (addr === null) {
    throw new RuntimeError({ kind: "NoAddress", service: spec.name, what: "http port" });
  }
  return addr;
}

/** The address of the port named `http`. */
export function httpAddr(endpoints: readonly Endpoint[]): SocketAddr | null {
  return endpoints.find((endpoint) => endpoint.name === "http")?.addr ?? null;
}

/** The fields of an `EngineDatabase`. */
export interface EngineDatabaseFields {
  name: string;
  role: string;
  password: string;
}

/** An engine's database and the role that owns it. Printing it never shows the password. */
export class EngineDatabase implements EngineDatabaseFields {
  readonly name: string;
  readonly role: string;
  readonly password: string;

  constructor(fields: EngineDatabaseFields) {
    this.name = fields.name;
    this.role = fields.role;
    this.password = fields.password;
  }

  /** The connection string for node-postgres: `url` with the parameters of `tls`. */
  nodePostgresUrl(server: URL, tls: EngineTls, caFile: string): URL | null {
    return engineDatabaseNodePostgresUrl(this, server, tls, caFile);
  }

  /** The connection string, as the role, from the server's own: same host, port and TLS mode. */
  url(server: URL): URL | null {
    return engineDatabaseUrl(this, server);
  }

  /** Rust's `Debug`: `EngineDatabase { name: "…", role: "…", .. }`. */
  toString(): string {
    return `EngineDatabase { name: ${debugStr(this.name)}, role: ${debugStr(this.role)}, .. }`;
  }

  /** Never the password, should anything serialize it. */
  toJSON(): { name: string; role: string } {
    return { name: this.name, role: this.role };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }
}

/** The connection string for node-postgres: `engineDatabaseUrl` with the parameters of `tls`. */
export function engineDatabaseNodePostgresUrl(
  db: EngineDatabaseFields,
  server: URL,
  tls: EngineTls,
  caFile: string,
): URL | null {
  const url = engineDatabaseUrl(db, server);
  if (url === null) return null;
  url.search = "";
  setQueryPairs(url, engineTlsNodePostgres(tls, caFile));
  return url;
}

/** The connection string, as the role, from the server's own: same host, port and TLS mode. */
export function engineDatabaseUrl(db: EngineDatabaseFields, server: URL): URL | null {
  const url = new URL(server.href);
  const tls = [...server.searchParams].filter(([key]) => key === "sslmode");
  url.search = "";
  if (tls.length > 0) setQueryPairs(url, tls);
  url.pathname = db.name;
  // `Url::set_username` fails, and so does this, where a URL cannot have credentials.
  if (cannotHaveUsernamePasswordPort(url)) return null;
  url.username = db.role;
  url.password = db.password;
  return url;
}

/**
 * How an engine reaches PostgreSQL over TLS, from the server's own connection:
 * its `sslmode`, whether the connection uses TLS, and the root certificate it names.
 * libpq and sqlx read `EngineDatabase.url` the way the server does.
 * node-postgres reads `prefer` and `require` as `verify-full`,
 * so an engine on it takes its parameters from `engineTlsNodePostgres`.
 *
 * - `off`: no TLS: the server's mode is `disable`, or `allow` or `prefer` against a PostgreSQL without TLS.
 * - `no_verify`: TLS, the certificate unchecked, as libpq's `prefer` and `require` without a root certificate.
 * - `verify`: TLS with the certificate checked against `ca` (the system's roots when `null`).
 *   `host` also checks that the certificate names the host, as `verify-full` does.
 */
export type EngineTls =
  | { readonly kind: "off" }
  | { readonly kind: "no_verify" }
  | { readonly kind: "verify"; readonly ca: string | null; readonly host: boolean };

/** What the server's own connection to PostgreSQL turned out to be. */
export type Wire = "tls" | "plain";

/** The variants of `Wire` under their Rust names. */
export const Wire = { Tls: "tls", Plain: "plain" } as const;

/** sqlx's `PgSslMode`, by the names `sslmode` takes (core's connect options carry it). */
export type PgSslMode = PgConnectOptions["sslMode"];

/** The variants of `PgSslMode` under their Rust names. */
export const PgSslMode = {
  Disable: "disable",
  Allow: "allow",
  Prefer: "prefer",
  Require: "require",
  VerifyCa: "verify-ca",
  VerifyFull: "verify-full",
} as const;

/** The `sslmode` sqlx reads from connection string `url` (`PgConnectOptions::from_str(url)?.get_ssl_mode()`). */
export function sslModeOf(url: URL | string): PgSslMode {
  return parsePgUrl(typeof url === "string" ? url : url.href).sslMode;
}

/** What libpq does with the server's `mode` and root certificate `ca` over `wire`. */
export function engineTlsOf(mode: PgSslMode, wire: Wire, ca: string | null): EngineTls {
  switch (mode) {
    case "disable":
      return { kind: "off" };
    case "allow":
    case "prefer":
      return wire === "plain" ? { kind: "off" } : { kind: "no_verify" };
    case "require":
      return ca === null ? { kind: "no_verify" } : { kind: "verify", ca, host: false };
    case "verify-ca":
      return { kind: "verify", ca, host: false };
    case "verify-full":
      return { kind: "verify", ca, host: true };
  }
}

/**
 * The query parameters that give node-postgres this TLS.
 * The engine first writes the root certificate to `caFile` inside its container.
 */
export function engineTlsNodePostgres(tls: EngineTls, caFile: string): [string, string][] {
  switch (tls.kind) {
    case "off":
      return [["sslmode", "disable"]];
    case "no_verify":
      return [["sslmode", "no-verify"]];
    case "verify":
      if (tls.ca === null) return [["sslmode", "verify-full"]];
      if (tls.host) {
        return [
          ["sslmode", "verify-full"],
          ["sslrootcert", caFile],
        ];
      }
      return [
        ["uselibpqcompat", "true"],
        ["sslmode", "verify-ca"],
        ["sslrootcert", caFile],
      ];
  }
}

/**
 * The query parameters that give a libpq-style driver this TLS: libpq itself, sqlx, pgx, JDBC, asyncpg,
 * Prisma or postgres.js, which encrypt without checking the certificate on `require`.
 * The driver reads the root certificate from `caFile`.
 */
export function engineTlsLibpq(tls: EngineTls, caFile: string): [string, string][] {
  switch (tls.kind) {
    case "off":
      return [["sslmode", "disable"]];
    case "no_verify":
      return [["sslmode", "require"]];
    case "verify": {
      const checked: [string, string] = ["sslmode", tls.host ? "verify-full" : "verify-ca"];
      return tls.ca === null ? [checked] : [checked, ["sslrootcert", caFile]];
    }
  }
}

/** The root certificate the engine needs, in PEM. */
export function engineTlsCa(tls: EngineTls): string | null {
  return tls.kind === "verify" ? tls.ca : null;
}

/** Rust's `Debug` of `EngineTls`, which shows whether there is a root certificate, never the certificate. */
export function engineTlsDebug(tls: EngineTls): string {
  switch (tls.kind) {
    case "off":
      return "Off";
    case "no_verify":
      return "NoVerify";
    case "verify":
      return `Verify { ca: ${tls.ca !== null}, host: ${tls.host} }`;
  }
}

/** The `EngineTls` variants and functions under their Rust names: `EngineTls.Off`, `EngineTls.of(…)`, … */
export const EngineTls = {
  Off: Object.freeze({ kind: "off" }) as EngineTls,
  NoVerify: Object.freeze({ kind: "no_verify" }) as EngineTls,
  Verify: (ca: string | null, host: boolean): EngineTls => ({ kind: "verify", ca, host }),
  of: engineTlsOf,
  nodePostgres: engineTlsNodePostgres,
  libpq: engineTlsLibpq,
  ca: engineTlsCa,
  debug: engineTlsDebug,
} as const;

/** The server's database TLS, for its engines: the pool's `sslmode`, the wire, the root certificate. */
export async function databaseTls(state: AppState): Promise<EngineTls> {
  const db = state.db();
  const sql = db.pool();
  const options = db.connectOptions();
  const tls = scalar<boolean>(
    await query(
      async () =>
        await sql.unsafe(
          "SELECT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false)",
        ),
    ),
  );
  const root = rootCertificate(serverUrl(state));
  let ca: string | null = null;
  if (root !== null && root.kind === "inline") ca = root.pem;
  if (root !== null && root.kind === "file") {
    try {
      ca = readToString(await readFile(root.path));
    } catch (error) {
      throw OmzError.domain(
        503,
        "engine_database_unavailable",
        `cannot read the database's root certificate ${root.path}: ${ioErrorText(error)}`,
        "Check sslrootcert in [database] url of server.toml.",
      );
    }
  }
  const wire: Wire = tls ? "tls" : "plain";
  return engineTlsOf(options.sslMode, wire, ca);
}

/** Where the server's connection finds its root certificate. */
export type RootCertificate = { kind: "file"; path: string } | { kind: "inline"; pem: string };

/** The `sslrootcert` of the server's connection string, which sqlx writes as `file: <path>` or the PEM itself. */
export function rootCertificate(server: URL): RootCertificate | null {
  const found = [...server.searchParams].find(([key]) => key === "sslrootcert");
  if (found === undefined) return null;
  const value = found[1];
  return value.startsWith("file: ")
    ? { kind: "file", path: value.slice("file: ".length) }
    : { kind: "inline", pem: value };
}

/** `<server database>_<id>` and its role, with the kept password; `null` before `provisionDatabase`. */
export async function engineDatabase(state: AppState, id: string): Promise<EngineDatabase | null> {
  const sql = state.db().sql;
  const server = await currentDatabase(sql);
  const password = await store.secret(state, id, DATABASE_PASSWORD);
  if (password === null || password === undefined) return null;
  return new EngineDatabase({
    name: databaseName(server, id),
    role: roleName(id, server),
    password,
  });
}

/** Creates the role and the database of `id`'s engine, or updates the role's password. Runs again safely. */
export async function provisionDatabase(state: AppState, id: string): Promise<EngineDatabase> {
  if (!isModuleId(id)) {
    throw OmzError.badRequest("invalid_module_id", `${id} is not a module id`);
  }
  const sql = state.db().sql;
  const server = await currentDatabase(sql);
  const db = new EngineDatabase({
    name: databaseName(server, id),
    role: roleName(id, server),
    password: await store.ensureSecret(state, id, DATABASE_PASSWORD),
  });
  const may = one(
    await query(
      async () =>
        await sql
          .unsafe(
            "SELECT rolsuper OR rolcreaterole, rolsuper OR rolcreatedb FROM pg_roles WHERE rolname = current_user",
          )
          .values(),
    ),
  );
  const missing = missingPrivileges([may[0] === true, may[1] === true]);
  if (missing !== null) throw cannotProvision(db, missing);
  const exists = scalar<boolean>(
    await query(
      async () => await sql.unsafe("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)", [db.role]),
    ),
  );
  const verb = exists ? "ALTER" : "CREATE";
  const password = db.password.replaceAll("'", "''");
  await run(sql, `${verb} ROLE ${db.role} LOGIN PASSWORD '${password}'`);
  await run(sql, `GRANT ${db.role} TO CURRENT_USER`);
  const created = scalar<boolean>(
    await query(
      async () => await sql.unsafe("SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1)", [db.name]),
    ),
  );
  if (!created) {
    await run(
      sql,
      `CREATE DATABASE ${quoted(db.name)} OWNER ${db.role} ENCODING 'UTF8' TEMPLATE template0`,
    );
  }
  return db;
}

/**
 * Drops what `provisionDatabase` made for `id`'s engine.
 * That is the database `<server database>_<id>`, its role, and the role's kept password.
 * Stop the engine first; the role's sessions still open on the database are ended.
 * Only a database the role owns goes.
 * One of that name that another role owns stays, and the call fails with 409 `engine_database_foreign`.
 * Runs again safely: what is gone stays gone.
 */
export async function dropDatabase(state: AppState, id: string): Promise<void> {
  if (!isModuleId(id)) {
    throw OmzError.badRequest("invalid_module_id", `${id} is not a module id`);
  }
  const sql = state.db().sql;
  const server = await currentDatabase(sql);
  const name = databaseName(server, id);
  const role = roleName(id, server);
  const found = await query(
    async () => await sql.unsafe("SELECT pg_get_userbyid(datdba)::text AS owner FROM pg_database WHERE datname = $1", [name]),
  );
  const owner = (found[0] as { owner?: string } | undefined)?.owner;
  if (owner !== undefined) {
    if (owner !== role) {
      throw OmzError.domain(
        409,
        "engine_database_foreign",
        `the database ${name} belongs to ${owner}, not to the engine's role ${role}, so it stays`,
        "Drop that database yourself if nothing needs it, then try again.",
      );
    }
    await dropOwnDatabase(sql, name);
  }
  const exists = scalar<boolean>(
    await query(async () => await sql.unsafe("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)", [role])),
  );
  if (exists) {
    await run(sql, `DROP OWNED BY ${role}`);
    await run(sql, `DROP ROLE ${role}`);
  }
  await store.deleteSecret(sql, id, DATABASE_PASSWORD);
}

/** How many times `dropOwnDatabase` ends the sessions and tries again while they close. */
const DROP_TRIES = 10;

/**
 * Ends the sessions on `name` that the server's user may end (the engine's role is one of its roles), then drops it.
 * Sessions that were ending, or that a stopping engine opened again, make PostgreSQL answer `55006 object_in_use`;
 * it tries again for a few seconds. Plain `DROP DATABASE`, since `WITH (FORCE)` refuses when an autovacuum worker
 * runs there.
 */
async function dropOwnDatabase(sql: Sql, name: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    await query(
      async () =>
        await sql.unsafe(
          "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity " +
            "WHERE datname = $1 AND pid <> pg_backend_pid() AND pg_has_role(current_user, usesysid, 'USAGE')",
          [name],
        ),
    );
    try {
      await sql.unsafe(`DROP DATABASE IF EXISTS ${quoted(name)}`);
      return;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "55006" || attempt >= DROP_TRIES) throw OmzError.from(error);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

/** The server's connection string, which engine connection strings are made from. */
export function serverConnection(state: AppState): URL {
  return serverUrl(state);
}

export function databaseName(server: string, id: string): string {
  return `${server}_${id}`;
}

export function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

async function currentDatabase(sql: Sql): Promise<string> {
  return scalar<string>(await query(async () => await sql.unsafe("SELECT current_database()")));
}

async function run(sql: Sql, text: string): Promise<void> {
  await query(async () => await sql.unsafe(text));
}

/**
 * What the server's database user lacks to make an engine's database, from whether it may create
 * roles and databases; `null` when it lacks nothing.
 */
export function missingPrivileges(may: readonly [boolean, boolean]): string | null {
  const [role, database] = may;
  if (role && database) return null;
  if (!role && !database) return "CREATEROLE and CREATEDB";
  return role ? "CREATEDB" : "CREATEROLE";
}

/** The error for a database user who lacks `missing` to make `db`. */
export function cannotProvision(db: EngineDatabaseFields, missing: string): OmzError {
  return OmzError.domain(
    503,
    "engine_database_unavailable",
    `the server's database user has no ${missing}, so it cannot create the role ${db.role} and the database ${db.name}`,
    "Give the server's database user CREATEROLE and CREATEDB (ALTER ROLE <user> CREATEROLE CREATEDB); the server tries again within a minute.",
  );
}

// helpers the Rust code got from sqlx, `url` and `std`

/** `query_scalar(…).fetch_one`: the first column of the first row. */
function scalar<T>(rows: readonly Record<string, unknown>[]): T {
  return Object.values(one(rows))[0] as T;
}

/**
 * `url.query_pairs_mut().extend_pairs(pairs)` on a URL without a query: the pairs serialized as
 * `application/x-www-form-urlencoded` (`URLSearchParams`, the same byte serializer as `form_urlencoded`).
 */
function setQueryPairs(url: URL, pairs: readonly [string, string][]): void {
  url.search = `?${new URLSearchParams(pairs).toString()}`;
}

/** `Url::cannot_have_username_password_port`: no host, an empty host, or a `file:` URL. */
function cannotHaveUsernamePasswordPort(url: URL): boolean {
  return url.host === "" || url.protocol === "file:";
}

/** Rust's `{:?}` of a `str`: quoted, with `"`, `\` and control characters escaped. */
function debugStr(text: string): string {
  let out = '"';
  for (const c of text) {
    const code = c.codePointAt(0) ?? 0;
    if (c === '"') out += '\\"';
    else if (c === "\\") out += "\\\\";
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (c === "\t") out += "\\t";
    else if (c === "\0") out += "\\0";
    else if (code < 0x20 || code === 0x7f) out += `\\u{${code.toString(16)}}`;
    else out += c;
  }
  return `${out}"`;
}

/** `fs::read_to_string`'s decoding: strict UTF-8, which fails with the `io::Error` Rust prints. */
function readToString(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("stream did not contain valid UTF-8");
  }
}

/** The runtime's message for a failed read (library wording; Rust printed `io::Error`'s `<strerror> (os error N)`). */
function ioErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
