//! PostgreSQL URLs follow sqlx-postgres 0.9.1 `PgConnectOptions::from_str`.
//! Rust-server `database_url` values retain their supported keys and `PG*` environment defaults.
//! `.pgpass` lookup and URL rejection behavior also match sqlx.
//! The WHATWG `URL` parser, `decodeURIComponent`, and `net.isIP` validate URL parts.
//! The `pgpass` package reads `.pgpass`; the adapter maps sqlx keys and defaults to these APIs.
//! [`toUrlLossy`] implements sqlx's `to_url_lossy()`.

import { existsSync, readFileSync, type Stats, statSync } from "node:fs";
import { isIP } from "node:net";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

import { logger } from "./log.ts";

/// `PgSslMode`: how hard the connection insists on TLS.
export type SslMode = "disable" | "allow" | "prefer" | "require" | "verify-ca" | "verify-full";

/// `CertificateInput`: a PEM given inline (only through `PGSSLROOTCERT`/`PGSSLCERT`/`PGSSLKEY`) or a file path.
export type CertificateInput = { kind: "inline"; pem: string } | { kind: "file"; path: string };

/// `PgConnectOptions`, field for field.
export interface PgConnectOptions {
  /// The host as written, IPv6 in brackets (`UrlHost::original`). A path here means a socket directory.
  host: string;
  port: number;
  /// The address to dial instead of resolving `host`: IPv4 as written, IPv6 in the URL standard's canonical form.
  hostaddr?: string;
  /// The directory of the Unix socket.
  socket?: string;
  username: string;
  password?: string;
  database?: string;
  sslMode: SslMode;
  sslRootCert?: CertificateInput;
  sslClientCert?: CertificateInput;
  sslClientKey?: CertificateInput;
  statementCacheCapacity: number;
  applicationName?: string;
  /// Always `"2"`: sqlx sent `extra_float_digits=2` and a URL cannot change it.
  extraFloatDigits?: string;
  /// The startup `options` parameter (`-c name=value …`).
  options?: string;
}

/// A connection URL sqlx refused (`sqlx::Error::Configuration`).
export class PgUrlError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "PgUrlError";
  }
}

/// What the parse reads from the machine, so tests can pin it.
export interface PgSystem {
  /// `whoami::username()`.
  username(): string;
  /// `std::env::home_dir()`.
  homeDir(): string | undefined;
  /// Whether a path exists (the socket probe of `default_host`).
  exists(path: string): boolean;
  /// The text of a `.pgpass` file, or `undefined` when it cannot be used (missing, unreadable, too open).
  readPgpass(path: string): string | undefined;
}

export type Env = (name: string) => string | undefined;

/// One `.pgpass` line as the `pgpass` package reads it.
interface PgpassEntry {
  host: string;
  port: string;
  database: string;
  user: string;
  password: string;
}

/// The `pgpass` package's line parser, matcher and file check (the package ships no types).
const pgpass = require("pgpass/lib/helper.js") as {
  parseLine(line: string): PgpassEntry | null;
  isValidEntry(entry: PgpassEntry): boolean;
  match(want: { host: string; port: number; database: string; user: string }, entry: PgpassEntry): boolean;
  usePgPass(stats: Stats, path: string): boolean;
};

const parseLog = logger("sqlx_postgres::options::parse");

const processEnv: Env = (name) => process.env[name];

/// The real machine: the passwd user name, `$HOME`, the file system.
export const SYSTEM: PgSystem = {
  username() {
    try {
      return userInfo().username;
    } catch {
      return "unknown";
    }
  },
  homeDir() {
    const home = process.env["HOME"];
    if (home !== undefined && home !== "") return home;
    try {
      return homedir();
    } catch {
      return undefined;
    }
  },
  exists: (path) => existsSync(path),
  readPgpass(path) {
    try {
      // The package accepts a plain file unreadable by group and others.
      // It ignores `.pgpass` when `PGPASSWORD` already provides the password.
      return pgpass.usePgPass(statSync(path), path) ? readFileSync(path, "utf8") : undefined;
    } catch {
      return undefined;
    }
  },
};

const SSL_MODES: readonly SslMode[] = ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"];

/// Parses `url` as `PgConnectOptions::from_str`.
/// Environment values initialize `new_without_pgpass` options before URL values override them.
/// When no URL password is present, reads one from `PGPASSFILE` or `~/.pgpass`.
/// Throws [`PgUrlError`] for inputs sqlx rejects.
export function parsePgUrl(url: string, env: Env = processEnv, system: PgSystem = SYSTEM): PgConnectOptions {
  const parsed = parseUrl(url);
  const options = newWithoutPgpass(env, system);

  // An opaque host holds no `/`, so a socket directory is a host written as `%2F…`.
  if (/^%2f/i.test(parsed.hostname)) options.socket = decode(parsed.hostname, "host");
  else if (parsed.hostname !== "") options.host = parsed.hostname;
  if (parsed.port !== "") options.port = Number(parsed.port);
  if (parsed.username !== "") options.username = decode(parsed.username, "user name");
  if (parsed.password !== "") options.password = decode(parsed.password, "password");
  const path = parsed.pathname.replace(/^\/+/, "");
  if (path !== "") options.database = decode(path, "database name");

  for (const [key, value] of parsed.searchParams) {
    switch (key) {
      case "sslmode":
      case "ssl-mode": {
        const mode = sslMode(value);
        if (mode === undefined) throw new PgUrlError(`unknown sslmode ${JSON.stringify(value)}`);
        options.sslMode = mode;
        break;
      }
      case "sslrootcert":
      case "ssl-root-cert":
      case "ssl-ca":
        options.sslRootCert = { kind: "file", path: value };
        break;
      case "sslcert":
      case "ssl-cert":
        options.sslClientCert = { kind: "file", path: value };
        break;
      case "sslkey":
      case "ssl-key":
        options.sslClientKey = { kind: "file", path: value };
        break;
      case "statement-cache-capacity":
        options.statementCacheCapacity = unsigned(value, 2n ** 64n - 1n, key);
        break;
      case "host":
        if (value.startsWith("/")) options.socket = value;
        else options.host = value;
        break;
      case "hostaddr": {
        const address = ipAddr(value);
        if (address === undefined) throw new PgUrlError(`invalid IP address ${JSON.stringify(value)} in hostaddr`);
        options.hostaddr = address;
        break;
      }
      case "port":
        options.port = unsigned(value, 65535n, key);
        break;
      case "dbname":
        options.database = value;
        break;
      case "user":
        options.username = value;
        break;
      case "password":
        options.password = value;
        break;
      case "application_name":
        options.applicationName = value;
        break;
      case "options":
        options.options = options.options === undefined ? value : `${options.options} ${value}`;
        break;
      default:
        if (key.startsWith("options[") && key.endsWith("]")) {
          addOptions(options, [[key.slice("options[".length, -1), value]]);
        } else {
          parseLog.warn("ignoring unrecognized connect parameter", { key, value });
        }
    }
  }

  if (options.password === undefined) {
    const password = loadPassword(env, system, options);
    if (password !== undefined) options.password = password;
  }
  return options;
}

/// The schemes the URL standard and the url crate treat as special.
const SPECIAL_SCHEMES = new Set(["ftp", "file", "http", "https", "ws", "wss"]);

/// `Url::parse` of the url crate. The URL standard fails on an empty user info before an empty host.
/// The url crate takes `@` at the end of the input, or `:@` before the end, `/`, `?` or `#`.
/// It does so when the scheme is not special, and such a URL reads as one without the user info.
function parseUrl(url: string): URL {
  try {
    return new URL(url);
  } catch (error) {
    const input = urlInput(url);
    const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(?:@$|:@(?=[/?#]|$))/.exec(input);
    const scheme = match?.[1];
    if (match === null || scheme === undefined || SPECIAL_SCHEMES.has(scheme.toLowerCase())) {
      throw new PgUrlError((error as Error).message, error);
    }
    try {
      return new URL(`${scheme}://${input.slice(match[0].length)}`);
    } catch (retry) {
      throw new PgUrlError((retry as Error).message, retry);
    }
  }
}

/// The input as both parsers read it: C0 controls and spaces trimmed at both ends, tabs and newlines removed.
function urlInput(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) <= 0x20) start++;
  while (end > start && text.charCodeAt(end - 1) <= 0x20) end--;
  return text.slice(start, end).replace(/[\t\n\r]/g, "");
}

/// `PgConnectOptions::new_without_pgpass()`: the defaults and the `PG*` environment variables. A variable sqlx
/// could not read is ignored.
export function newWithoutPgpass(env: Env = processEnv, system: PgSystem = SYSTEM): PgConnectOptions {
  let port = 5432;
  try {
    port = unsigned(env("PGPORT") ?? "5432", 65535n, "PGPORT");
  } catch {
    // sqlx's default
  }
  const options: PgConnectOptions = {
    host: env("PGHOST") ?? defaultHost(port, system),
    port,
    username: env("PGUSER") ?? system.username(),
    sslMode: sslMode(env("PGSSLMODE") ?? "prefer") ?? "prefer",
    statementCacheCapacity: 100,
    extraFloatDigits: "2",
  };
  const hostaddr = ipAddr(env("PGHOSTADDR") ?? "");
  if (hostaddr !== undefined) options.hostaddr = hostaddr;
  setIfDefined(options, "password", env("PGPASSWORD"));
  setIfDefined(options, "database", env("PGDATABASE"));
  const root = env("PGSSLROOTCERT");
  if (root !== undefined) options.sslRootCert = certificateInput(root);
  const cert = env("PGSSLCERT");
  if (cert !== undefined) options.sslClientCert = certificateInput(cert);
  const key = env("PGSSLKEY");
  if (key !== undefined) options.sslClientKey = certificateInput(key);
  setIfDefined(options, "applicationName", env("PGAPPNAME"));
  setIfDefined(options, "options", env("PGOPTIONS"));
  return options;
}

function setIfDefined<K extends "password" | "database" | "applicationName" | "options">(
  options: PgConnectOptions,
  key: K,
  value: string | undefined,
): void {
  if (value !== undefined) options[key] = value;
}

/// `default_host`: the first socket directory that has `.s.PGSQL.<port>`, else `localhost`.
function defaultHost(port: number, system: PgSystem): string {
  for (const candidate of ["/var/run/postgresql", "/private/tmp", "/tmp"]) {
    if (system.exists(join(candidate, `.s.PGSQL.${port}`))) return candidate;
  }
  return "localhost";
}

/// `CertificateInput::from(String)`: inline when it looks like PEM, else a path.
function certificateInput(value: string): CertificateInput {
  const trimmed = value.trim();
  return trimmed.startsWith("-----BEGIN") && trimmed.endsWith("-----")
    ? { kind: "inline", pem: value }
    : { kind: "file", path: value };
}

/// `PgSslMode::from_str`: one of the six modes, in any case.
function sslMode(value: string): SslMode | undefined {
  const mode = value.toLowerCase();
  return SSL_MODES.find((known) => known === mode);
}

/// Rust's `str::parse` of an unsigned integer up to `max`: digits after an optional `+`.
function unsigned(text: string, max: bigint, what: string): number {
  if (!/^\+?[0-9]+$/.test(text) || BigInt(text) > max) throw new PgUrlError(`invalid ${what} ${JSON.stringify(text)}`);
  return Number(text);
}

/// `IpAddr::from_str`: an IPv4 or IPv6 address without a zone, or `undefined`.
/// IPv6 is written as Rust's `Display` writes it: the URL standard's form, but an IPv4-mapped address dotted.
function ipAddr(text: string): string | undefined {
  const family = isIP(text);
  if (family === 4) return text;
  if (family !== 6 || text.includes("%")) return undefined;
  let canonical: string;
  try {
    canonical = new URL(`http://[${text}]`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (mapped === null) return canonical;
  const [high, low] = [mapped[1], mapped[2]].map((group) => Number.parseInt(group ?? "0", 16)) as [number, number];
  return `::ffff:${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/// `percent_decode_str(text).decode_utf8()`: a `%` without two hex digits stays as written; bytes that are not
/// UTF-8 are refused.
function decode(text: string, what: string): string {
  try {
    return decodeURIComponent(text.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"));
  } catch (error) {
    throw new PgUrlError(`the ${what} is not UTF-8 once percent-decoded`, error);
  }
}

/// `PgConnectOptions::options`: appends `-c name=value`, spaces and backslashes escaped.
export function addOptions(options: PgConnectOptions, pairs: [string, string][]): PgConnectOptions {
  let text = options.options ?? "";
  for (const [key, value] of pairs) {
    if (text !== "") text += " ";
    text += `-c ${`${key}=${value}`.replace(/[ \\]/g, (c) => `\\${c}`)}`;
  }
  options.options = text;
  return options;
}

/// `load_password`: `PGPASSFILE` first, then `~/.pgpass` (sqlx tried both where libpq stops at `PGPASSFILE`).
function loadPassword(env: Env, system: PgSystem, options: PgConnectOptions): string | undefined {
  const home = system.homeDir();
  for (const file of [env("PGPASSFILE"), home === undefined ? undefined : join(home, ".pgpass")]) {
    const text = file === undefined ? undefined : system.readPgpass(file);
    const password = text === undefined ? undefined : pgpassPassword(text, options);
    if (password !== undefined) return password;
  }
  return undefined;
}

/// Returns the password from the first matching `.pgpass` entry.
/// The entry must match `options` by host, port, database, and user.
/// The `pgpass` package parses the file.
export function pgpassPassword(
  text: string,
  options: Pick<PgConnectOptions, "host" | "port" | "username" | "database">,
): string | undefined {
  const want = { host: options.host, port: options.port, database: options.database ?? "", user: options.username };
  for (const line of text.split(/\r?\n/)) {
    const entry = pgpass.parseLine(line);
    if (entry !== null && pgpass.isValidEntry(entry) && pgpass.match(want, entry)) return entry.password;
  }
  return undefined;
}

/// `CertificateInput`'s `Display`: the PEM itself, or `file: <path>`.
export function showCertificate(input: CertificateInput): string {
  return input.kind === "inline" ? input.pem : `file: ${input.path}`;
}

/// `utf8_percent_encode(…, NON_ALPHANUMERIC)`: every byte but ASCII letters and digits as `%XX`.
function encodeNonAlphanumeric(text: string): string {
  return encodeURIComponent(text).replace(/[-_.!~*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/// sqlx's `to_url_lossy()` (`build_url`): user, host or socket, port, password, database, then `hostaddr`,
/// `sslmode`, the certificates as displayed and `statement-cache-capacity`. Options, `application_name`
/// and the like are lost. Throws where sqlx panicked on an URL it could not parse back.
export function toUrlLossy(options: PgConnectOptions): string {
  const raw =
    options.socket === undefined
      ? `postgres://${options.username}@${options.host}:${options.port}`
      : `postgres://${options.username}@${encodeNonAlphanumeric(options.socket)}:${options.port}`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch (error) {
    throw new Error(`BUG: generated un-parseable URL ${JSON.stringify(raw)}`, { cause: error });
  }
  if (options.password !== undefined) url.password = encodeNonAlphanumeric(options.password);
  if (options.database !== undefined) url.pathname = options.database;
  const query = new URLSearchParams();
  if (options.hostaddr !== undefined) query.append("hostaddr", options.hostaddr);
  query.append("sslmode", options.sslMode);
  if (options.sslRootCert !== undefined) query.append("sslrootcert", showCertificate(options.sslRootCert));
  if (options.sslClientCert !== undefined) query.append("sslcert", showCertificate(options.sslClientCert));
  if (options.sslClientKey !== undefined) query.append("sslkey", showCertificate(options.sslClientKey));
  query.append("statement-cache-capacity", String(options.statementCacheCapacity));
  // Appended by hand: Bun's `search` setter adds a `/` to an empty path.
  return `${url.href}?${query.toString()}`;
}

/// `make_socket_path`: the Unix socket file, from `socket` or a `host` that is a path.
export function socketPath(options: PgConnectOptions): string | undefined {
  if (options.socket !== undefined) return `${options.socket}/.s.PGSQL.${options.port}`;
  if (options.host.startsWith("/")) return `${options.host}/.s.PGSQL.${options.port}`;
  return undefined;
}

/// `UrlHost::stripped`: the host without the brackets of an IPv6 literal.
export function strippedHost(options: PgConnectOptions): string {
  const host = options.host;
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}
