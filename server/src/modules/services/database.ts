// A service's place in the server's database.
// It gets a schema of its own, owned by a login role of its own when the server's user may create roles.
// Its connection string reaches it as `DATABASE_URL`.
//
// Rust's `url::Url` is the WHATWG `URL` here; for `postgres:` URLs both keep the host opaque, percent-encode
// user info with the same set and write query pairs as `application/x-www-form-urlencoded`.
// `serviceUrl` returns `null` where Rust returned `None`. Errors are thrown as `OmzError`.

import { createHash } from "node:crypto";
import { z } from "zod";

import { type AppState, OmzError, one, query, type Sql, toUrlLossy } from "../../core/index.ts";
import { type EngineTls, engineTlsLibpq, engineTlsNodePostgres, quoted as quotedName } from "./engines.ts";
import { type DatabaseDriver, isModuleId } from "./manifest.ts";

/** How the service reaches its schema (serde: tagged by `kind`, snake_case). */
export type Access =
  /** A login role that owns the schema and nothing else. */
  | { kind: "own"; role: string }
  /** The server's own credentials with the schema first on the search path, when roles cannot be made. */
  | { kind: "shared" };

/** The `Access` variants under their Rust names: `Access.Own(role)`, `Access.Shared`. */
export const Access = {
  Own: (role: string): Access => ({ kind: "own", role }),
  Shared: Object.freeze({ kind: "shared" }) as Access,
} as const;

/** Reads an `Access` as serde did. */
export const AccessSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("own"), role: z.string() }),
  z.object({ kind: z.literal("shared") }),
]);

/** Whether two `Access` values are equal (`PartialEq`). */
export function accessEquals(a: Access, b: Access): boolean {
  if (a.kind === "own" && b.kind === "own") return a.role === b.role;
  return a.kind === b.kind;
}

/**
 * `omz_svc_<id>_<6 hex of the database name>`.
 * Role names are global to a Postgres server, so the database name keeps two installs on one Postgres apart.
 */
export function roleName(id: string, database: string): string {
  const tag = createHash("sha256").update(database, "utf8").digest("hex").slice(0, 6);
  return `omz_svc_${id}_${tag}`;
}

function checked(id: string): string {
  if (isModuleId(id)) return id;
  throw OmzError.badRequest("invalid_module_id", `${id} is not a module id`);
}

async function run(sql: Sql, text: string): Promise<void> {
  await query(() => sql.unsafe(text));
}

async function scalar<T>(sql: Sql, text: string, params: unknown[] = []): Promise<T> {
  const rows = await query(() => sql.unsafe(text, params as never[]));
  return Object.values(one(rows))[0] as T;
}

async function databaseName(sql: Sql): Promise<string> {
  return scalar<string>(sql, "SELECT current_database()");
}

/** Creates the schema `<id>` and, when allowed, its owner role with `password`. Runs again safely. */
export async function provision(state: AppState, id: string, password: string): Promise<Access> {
  const module = checked(id);
  const sql = state.db().pool();
  const role = roleName(module, await databaseName(sql));
  const exists = await scalar<boolean>(sql, "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)", [role]);
  const mayCreate = await scalar<boolean>(
    sql,
    "SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user",
  );
  if (!mayCreate) {
    await run(sql, `CREATE SCHEMA IF NOT EXISTS ${module}`);
    return Access.Shared;
  }
  const verb = exists ? "ALTER" : "CREATE";
  const quoted = password.replaceAll("'", "''");
  await run(sql, `${verb} ROLE ${role} LOGIN PASSWORD '${quoted}'`);
  await run(sql, `GRANT ${role} TO CURRENT_USER`);
  await run(sql, `CREATE SCHEMA IF NOT EXISTS ${module} AUTHORIZATION ${role}`);
  await run(sql, `ALTER SCHEMA ${module} OWNER TO ${role}`);
  await run(sql, `ALTER ROLE ${role} SET search_path = ${module}`);
  await run(
    sql,
    `DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO ${role}', current_database()); END $$`,
  );
  return Access.Own(role);
}

/**
 * Drops the schema with everything in it, and the role when the service had its own.
 * The names are quoted identifiers, and the schema's comes from a checked module id.
 */
export async function purge(state: AppState, id: string, access: Access): Promise<void> {
  const module = checked(id);
  const sql = state.db().pool();
  await run(sql, `DROP SCHEMA IF EXISTS ${quotedName(module)} CASCADE`);
  if (access.kind === "own") {
    const exists = await scalar<boolean>(sql, "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)", [
      access.role,
    ]);
    if (exists) {
      await run(sql, `DROP OWNED BY ${quotedName(access.role)}`);
      await run(sql, `DROP ROLE ${quotedName(access.role)}`);
    }
  }
}

/**
 * Drops the schema `<id>` and the module's own role, whichever of them exist, whatever the manifest says now:
 * an update may have turned `database` off after they were made.
 */
export async function purgeAny(state: AppState, id: string): Promise<void> {
  const role = roleName(checked(id), await databaseName(state.db().pool()));
  await purge(state, id, Access.Own(role));
}

/**
 * Drops what [`purgeAny`] drops when the schema `<id>` or the module's own role is there.
 * Answers whether one was. It is for the data a removal without purge kept, whose module has no row any more.
 */
export async function purgeKept(state: AppState, id: string): Promise<boolean> {
  const module = checked(id);
  const sql = state.db().pool();
  const role = roleName(module, await databaseName(sql));
  const found = await scalar<boolean>(
    sql,
    "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) " +
      "OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $2)",
    [module, role],
  );
  if (found) await purge(state, module, Access.Own(role));
  return found;
}

/**
 * The `DATABASE_URL` of the service: the server's database, as the service's role, or as the server
 * with `search_path` set to the schema. `null` when `server` has no host.
 * None of the server's parameters stay, since drivers send unknown ones to PostgreSQL as settings;
 * `tls` gives the TLS parameters in the words of the service's driver ([`tlsParams`]).
 */
export function serviceUrl(
  server: URL,
  id: string,
  access: Access,
  password: string,
  tls: readonly (readonly [string, string])[],
): URL | null {
  const url = new URL(server.href);
  url.search = "";
  if (access.kind === "own") {
    // `Url::set_username` fails on a URL without a host (or with an empty one).
    if (url.host === "") return null;
    url.username = access.role;
    url.password = password;
  }
  const shared: [string, string] | null = access.kind === "shared" ? ["options", `-c search_path=${id}`] : null;
  if (tls.length > 0 || shared !== null) {
    for (const [key, value] of tls) url.searchParams.append(key, value);
    if (shared !== null) url.searchParams.append(shared[0], shared[1]);
  }
  return url;
}

/**
 * Where a service in a K3s pod finds the database's root certificate, which it gets in `DATABASE_CA` and writes
 * there before it connects; `sslrootcert` in its `DATABASE_URL` names this file.
 * A unit's env file cannot hold the certificate, so the server writes it for the unit ([`withRootCert`]).
 */
export function caFile(id: string): string {
  return `/tmp/omz-${id}-database-ca.pem`;
}

/**
 * `url` with `sslrootcert` naming `file` instead of [`caFile`]: the root certificate the server wrote for a unit.
 * A URL without `sslrootcert` comes back as it is.
 */
export function withRootCert(url: string, file: string): string {
  const parsed = new URL(url);
  if (!parsed.searchParams.has("sslrootcert")) return url;
  parsed.searchParams.set("sslrootcert", file);
  return parsed.toString();
}

/** The TLS parameters of service `id`'s `DATABASE_URL`: the server's own TLS, as `driver` reads it. */
export function tlsParams(id: string, driver: DatabaseDriver, tls: EngineTls): [string, string][] {
  const file = caFile(id);
  switch (driver) {
    case "libpq":
      return engineTlsLibpq(tls, file);
    case "node-postgres":
      return engineTlsNodePostgres(tls, file);
  }
}

/**
 * The server's own connection string, from its pool: sqlx's `connect_options().to_url_lossy()`, which core's
 * `toUrlLossy` reproduces over the options the pool was opened with (`sslmode` always named, `disable` included).
 */
export function serverUrl(state: AppState): URL {
  return new URL(toUrlLossy(state.db().connectOptions()));
}
