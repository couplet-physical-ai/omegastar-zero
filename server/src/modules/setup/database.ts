//! The user's PostgreSQL: checking the connection string and preparing the schemas every component uses.

import { unescape } from "node:querystring";

import ipaddr from "ipaddr.js";
import postgres from "postgres";

import {
  clientOptions,
  OmzError,
  parsePgUrl,
  type PgConnectOptions,
  RowNotFound,
  SETUP_COMPLETE,
} from "../../core/index.ts";
import { Elapsed, SetupError } from "./error.ts";

const CONNECT_TIMEOUT_MS = 10_000;
/// Zulip 11 needs PostgreSQL 14 or newer.
const MIN_VERSION = 140_000;
/// Roughly what the services hold at once, plus the daemon's pool.
const WANTED_CONNECTIONS = 60;

// The connection string

/// A text that is not a URL (`url::ParseError`), with the WHATWG parser's message.
export class UrlParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UrlParseError";
  }
}

/// `Url::parse`: the WHATWG parser, which accepts and refuses what the `url` crate does.
function parseUrl(text: string): URL {
  try {
    return new URL(text);
  } catch (error) {
    throw new UrlParseError(error instanceof Error ? error.message : String(error));
  }
}

/// `percent_decode_str(text).decode_utf8_lossy()`.
function decode(text: string): string {
  return unescape(text);
}

/// `utf8_percent_encode(text, COMPONENT)`: everything but the unreserved characters of RFC 3986, upper-case hex.
function encode(text: string): string {
  return encodeURIComponent(text).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
}

function invalidUrl(reason: string): SetupError {
  return new SetupError({ kind: "DatabaseUrl", reason });
}

/// A parsed `postgres://` connection string, in the shapes each service wants it.
export class Dsn {
  constructor(
    readonly url: string,
    readonly host: string,
    readonly port: number,
    readonly user: string,
    readonly password: string,
    readonly database: string,
    readonly sslmode: string | undefined,
  ) {}

  static parse(text: string): Dsn {
    let url: URL;
    try {
      url = parseUrl(text.trim());
    } catch (error) {
      throw new SetupError({ kind: "DatabaseUrlSyntax", source: error });
    }
    const scheme = url.protocol.slice(0, -1);
    if (scheme !== "postgres" && scheme !== "postgresql") {
      throw invalidUrl("the scheme must be postgres://");
    }
    const host = url.hostname;
    if (host === "") throw invalidUrl("no host");
    if (url.username === "") throw invalidUrl("no user");
    const database = decode(url.pathname.replace(/^\/+/, ""));
    if (database === "" || database.includes("/")) throw invalidUrl("no database name");
    const sslmode = url.searchParams.get("sslmode") ?? undefined;
    return new Dsn(
      text.trim(),
      host,
      url.port === "" ? 5432 : Number(url.port),
      decode(url.username),
      decode(url.password),
      database,
      sslmode,
    );
  }

  jdbcUrl(): string {
    const base = `jdbc:postgresql://${this.host}:${this.port}/${this.database}`;
    return this.sslmode === undefined ? base : `${base}?sslmode=${this.sslmode}`;
  }

  /// Pins Vaultwarden's tables to the `vault` schema with a startup option.
  vaultwardenUrl(): string {
    const ssl = this.sslmode === undefined ? "" : `&sslmode=${this.sslmode}`;
    return (
      `postgresql://${encode(this.user)}:${encode(this.password)}@${this.host}:${this.port}/` +
      `${encode(this.database)}?options=-c%20search_path%3Dvault${ssl}`
    );
  }

  /// `PartialEq`.
  equals(other: Dsn): boolean {
    return (
      this.url === other.url &&
      this.host === other.host &&
      this.port === other.port &&
      this.user === other.user &&
      this.password === other.password &&
      this.database === other.database &&
      this.sslmode === other.sslmode
    );
  }

  /// The Rust `Debug` text, which leaves the password out.
  debug(): string {
    return `Dsn(${this.user}@${this.host}:${this.port}/${this.database})`;
  }

  toString(): string {
    return this.debug();
  }

  toJSON(): string {
    return this.debug();
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.debug();
  }
}

/// Whether `host`, as a URL names it, is this machine:
/// `localhost`, a loopback address (127.0.0.0/8, ::1) or the unspecified address.
export function namesThisMachine(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  const bare = name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
  if (!ipaddr.isValid(bare)) return false;
  const range = ipaddr.process(bare).range();
  return range === "loopback" || range === "unspecified";
}

/// Refuses a database on this machine's loopback.
/// The bundled services run in K3s pods, where the loopback is the pod's own, so they would never reach it.
/// `podNetwork` is the address range of the pods, which `pg_hba.conf` must allow.
export function refuseLoopback(dsn: Dsn, podNetwork: string): void {
  if (!namesThisMachine(dsn.host)) return;
  throw OmzError.field(
    "database_on_loopback",
    "url",
    `${dsn.host} names this machine, but the services run in K3s pods, where it names the pod itself. ` +
      `Make PostgreSQL listen on an address the pods reach, such as this machine's own address, ` +
      `allow ${podNetwork} in pg_hba.conf, and give that address here (docs/k3s.md#requirements).`,
  );
}

// One connection that can be dropped

type Reserved = postgres.ReservedSql<Record<string, never>>;
type Sql = postgres.Sql<Record<string, never>>;

/// This holds a one-connection pool and a `kill` function.
/// Calling `kill` drops the connection as Rust drops a `PgConnection` or its connect future.
/// It closes the socket immediately, even during the TCP handshake.
interface Connecting {
  sql: Sql;
  kill: () => Promise<void>;
}

/// Mirrors `PgConnection::connect_with(options)` using core's client options.
/// It opens one plain connection and preserves the URL's startup `options` without `search_path`.
/// Unlike the daemon pool, this connection uses our 10-second limit.
function open(options: PgConnectOptions): Connecting {
  const dropped = new AbortController();
  const base = clientOptions(options, dropped.signal);
  const connection: Record<string, string> = { ...(base.connection as Record<string, string>) };
  if (options.options === undefined) delete connection["options"];
  else connection["options"] = options.options;
  const sql = postgres({
    ...base,
    max: 1,
    connect_timeout: 0,
    idle_timeout: 0,
    max_lifetime: 0,
    connection,
  } as postgres.Options<Record<string, never>>) as unknown as Sql;
  const kill = async () => {
    // No new socket from here on, so a reconnect of the pool fails at once; every socket closes and the pool
    // ends, which rejects what waits on it.
    dropped.abort();
    await sql.end({ timeout: 0 }).catch(() => {});
  };
  return { sql, kill };
}

/// Settles as `work` does, or rejects with the abort reason as soon as `signal` aborts.
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) {
    void work.catch(() => {});
    return Promise.reject(signal.reason);
  }
  let stop: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => {
    if (stop !== undefined) signal.removeEventListener("abort", stop);
  });
}

/// Opens one connection. It gives up and drops the attempt after [`CONNECT_TIMEOUT_MS`]
/// or when `signal` aborts, matching a dropped Rust future.
async function connect(dsn: Dsn, signal: AbortSignal | undefined): Promise<Connecting & { conn: Reserved }> {
  let opened: Connecting;
  try {
    // A certificate or key the URL names that cannot be read or used fails here, as a connect error.
    opened = open(parsePgUrl(dsn.url));
  } catch (error) {
    throw new SetupError({ kind: "DatabaseConnect", source: error });
  }
  const { sql, kill } = opened;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), CONNECT_TIMEOUT_MS);
  });
  try {
    const conn = await untilAborted(Promise.race([sql.reserve(), timedOut]), signal);
    if (conn === "timeout") {
      throw new SetupError({ kind: "DatabaseTimeout", seconds: CONNECT_TIMEOUT_MS / 1000, source: new Elapsed() });
    }
    return { sql, kill, conn };
  } catch (error) {
    // A dropped connect future: the socket goes away with it.
    await kill();
    if (signal?.aborted) throw signal.reason;
    if (error instanceof SetupError) throw error;
    throw new SetupError({ kind: "DatabaseConnect", source: error });
  } finally {
    clearTimeout(timer);
  }
}

/// Checks that the role may create schemas on a recent enough server,
/// and that the database holds no server that finished setup. Then it creates the schemas.
/// Returns a one-line description, with a warning when `max_connections` is low
/// and one when the role may not make roles and databases.
///
/// When `signal` aborts, the operation stops like a dropped Rust future.
/// It cancels the connection attempt or running query and closes the socket.
/// The promise rejects with the abort reason.
export async function prepare(dsn: Dsn, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw signal.reason;
  const { sql, kill, conn } = await connect(dsn, signal);
  let closed = false;
  const dropped = () => void kill();
  signal?.addEventListener("abort", dropped, { once: true });
  try {
    const connectError = (error: unknown) =>
      signal?.aborted ? signal.reason : new SetupError({ kind: "DatabaseConnect", source: error });
    let row: unknown[];
    try {
      const rows = await untilAborted(
        conn
          .unsafe(
            "SELECT current_user::text, current_database()::text, current_setting('server_version'), " +
              "current_setting('server_version_num')::int, current_setting('max_connections')::int, " +
              "has_database_privilege(current_user, current_database(), 'CREATE'), " +
              "(SELECT pg_encoding_to_char(encoding)::text FROM pg_database WHERE datname = current_database()), " +
              // Whether omz.settings exists and this role may read it; the catalog needs no right on the schema.
              "COALESCE((SELECT has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT') " +
              "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace " +
              "WHERE n.nspname = 'omz' AND c.relname = 'settings'), false), " +
              "(SELECT rolsuper OR (rolcreaterole AND rolcreatedb) FROM pg_roles WHERE rolname = current_user)",
          )
          .values(),
        signal,
      );
      const first = rows[0] as unknown[] | undefined;
      if (first === undefined) {
        throw new RowNotFound();
      }
      row = first;
    } catch (error) {
      throw connectError(error);
    }
    const [user, database, versionText, versionNum, maxConnections, canCreate, encoding, hasSettings, makesRoles] =
      row as [string, string, string, number, number, boolean, string, boolean, boolean | null];
    const version = versionText.trim().split(/\p{White_Space}+/u)[0] ?? "";
    checkVersion(versionNum, version);
    checkEncoding(encoding, database);
    if (!canCreate) {
      throw new SetupError({
        kind: "DatabaseCheck",
        code: "database_no_create",
        message: `role ${user} may not create schemas in database ${database}`,
      });
    }
    if (hasSettings) {
      let finished: boolean;
      try {
        const rows = await untilAborted(
          conn
            .unsafe("SELECT EXISTS (SELECT 1 FROM omz.settings WHERE key = $1 AND value = 'true'::jsonb)", [
              SETUP_COMPLETE,
            ])
            .values(),
          signal,
        );
        finished = (rows[0] as unknown[] | undefined)?.[0] === true;
      } catch (error) {
        throw connectError(error);
      }
      checkUnused(finished, database);
    }
    try {
      await untilAborted(
        conn
          .unsafe(
            "CREATE SCHEMA IF NOT EXISTS omz; CREATE SCHEMA IF NOT EXISTS keycloak; " +
              "CREATE SCHEMA IF NOT EXISTS vault; CREATE SCHEMA IF NOT EXISTS zulip;",
          )
          .simple(),
        signal,
      );
    } catch (error) {
      throw connectError(error);
    }
    conn.release();
    try {
      await untilAborted(sql.end({ timeout: 5 }), signal);
      closed = true;
    } catch (error) {
      throw connectError(error);
    }
    const detail = `PostgreSQL ${version}, database ${database} as ${user}`;
    const warnings = [connectionsWarning(maxConnections), privilegesWarning(user, makesRoles === true)];
    return [detail, ...warnings.filter((warning) => warning !== undefined)].join("; ");
  } finally {
    signal?.removeEventListener("abort", dropped);
    if (!closed) await kill();
  }
}

/// Refuses a database whose `omz` schema holds a server that finished setup.
/// Attaching it would put this server in ready mode in the middle of its setup, with another install's data.
export function checkUnused(finished: boolean, database: string): void {
  if (!finished) return;
  throw OmzError.field(
    "database_in_use",
    "url",
    `database ${database} already holds an Omegastar Zero server that finished setup. Give setup an empty database. ` +
      `To reinstall or move that server and keep its data, put back its /etc/omegastar-zero and ` +
      `/var/lib/omegastar-zero first (docs/install.md#reinstall-or-move-a-server).`,
  );
}

export function checkVersion(versionNum: number, version: string): void {
  if (versionNum < MIN_VERSION) {
    throw new SetupError({
      kind: "DatabaseCheck",
      code: "database_too_old",
      message: `PostgreSQL ${version} is too old; 14 or newer is needed`,
    });
  }
}

/// The services store text in every language, which only a UTF-8 database holds.
export function checkEncoding(encoding: string, database: string): void {
  if (encoding === "UTF8") return;
  throw new SetupError({
    kind: "DatabaseCheck",
    code: "database_not_utf8",
    message:
      `database ${database} uses the ${encoding} encoding, but UTF-8 is needed. A cluster created without a locale ` +
      `defaults to SQL_ASCII. Create a new database with: CREATE DATABASE ${database}_utf8 OWNER <user> ` +
      `ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0; then give setup its URL`,
  });
}

/// Tasks, CRM, Sign and the service modules each make a database or a login of their own, which needs
/// CREATEROLE and CREATEDB. Without them setup still runs, and those modules fail when they are turned on.
export function privilegesWarning(user: string, makesRoles: boolean): string | undefined {
  if (makesRoles) return undefined;
  const role = /^[a-z_][a-z0-9_]*$/.test(user) ? user : `"${user.replaceAll('"', '""')}"`;
  return (
    `warning: role ${user} lacks CREATEROLE or CREATEDB, which Tasks, CRM, Sign and the service modules need ` +
    `(ALTER ROLE ${role} CREATEROLE CREATEDB)`
  );
}

export function connectionsWarning(maxConnections: number): string | undefined {
  return maxConnections < WANTED_CONNECTIONS
    ? `warning: max_connections is ${maxConnections}, the services need about ${WANTED_CONNECTIONS}`
    : undefined;
}
