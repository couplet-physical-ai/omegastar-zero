//! A Postgres connection URL read the way sqlx-postgres 0.9.1 read it (`PgConnectOptions::from_str`), so every
//! `database_url` that worked with the Rust server still works: the same keys, the same `PG*` environment defaults,
//! the same `.pgpass` lookup and the same errors. [`toUrlLossy`] is sqlx's `to_url_lossy()`.

import { closeSync, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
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
  /// The address to dial instead of resolving `host`, in Rust's `IpAddr` display form.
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

/// `sqlx::Error::Configuration`, displayed as sqlx displays it.
export class PgUrlError extends Error {
  constructor(message: string) {
    super(`error with configuration: ${message}`);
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
  /// The bytes of a `.pgpass` file, or `undefined` when it cannot be used (missing, unreadable, too open).
  readPgpass(path: string): Uint8Array | undefined;
}

export type Env = (name: string) => string | undefined;

const parseLog = logger("sqlx_postgres::options::parse");
const pgpassLog = logger("sqlx_postgres::options::pgpass");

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
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") {
        pgpassLog.debug("`.pgpass` file not found", { path });
      } else {
        pgpassLog.warn(`Failed to open \`.pgpass\` file: ${String(error)}`, { path });
      }
      return undefined;
    }
    try {
      if (process.platform === "linux") {
        const mode = fstatSync(fd).mode;
        if ((mode & 0o77) !== 0) {
          pgpassLog.warn("Ignoring path. Permissions are not strict enough", {
            path,
            permissions: mode.toString(8),
          });
          return undefined;
        }
      }
      return readFileSync(fd);
    } catch {
      return undefined;
    } finally {
      closeSync(fd);
    }
  },
};

/// `PgConnectOptions::from_str(url)`: the `PG*` variables of `env` first (`new_without_pgpass`), the URL over
/// them, then the password from `PGPASSFILE` or `~/.pgpass` when none was given. Throws [`PgUrlError`] where sqlx failed.
export function parsePgUrl(url: string, env: Env = processEnv, system: PgSystem = SYSTEM): PgConnectOptions {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PgUrlError(urlParseError(url));
  }
  const options = newWithoutPgpass(env, system);

  if (parsed.hostname !== "") {
    const host = parsed.hostname;
    const bytes = percentDecode(host);
    if (bytes[0] === 0x2f) options.socket = decodeUtf8(bytes);
    else options.host = host;
  }
  if (parsed.port !== "") options.port = Number(parsed.port);
  if (parsed.username !== "") options.username = decodeUtf8(percentDecode(parsed.username));
  if (parsed.password !== "") options.password = decodeUtf8(percentDecode(parsed.password));
  const path = parsed.pathname.replace(/^\/+/, "");
  if (path !== "") options.database = decodeUtf8(percentDecode(path));

  for (const [key, value] of new URLSearchParams(parsed.search)) {
    switch (key) {
      case "sslmode":
      case "ssl-mode":
        options.sslMode = parseSslMode(value, true);
        break;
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
        options.statementCacheCapacity = Number(parseUnsigned(value, 18446744073709551615n));
        break;
      case "host":
        if (value.startsWith("/")) options.socket = value;
        else options.host = value;
        break;
      case "hostaddr": {
        const address = parseIpAddr(value);
        if (address === undefined) throw new PgUrlError("invalid IP address syntax");
        options.hostaddr = address;
        break;
      }
      case "port":
        options.port = Number(parseUnsigned(value, 65535n));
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
        if (key.startsWith("options[")) {
          const name = key.slice("options[".length);
          if (name.endsWith("]")) addOptions(options, [[name.slice(0, -1), value]]);
        } else {
          parseLog.warn("ignoring unrecognized connect parameter", { key, value });
        }
    }
  }

  if (options.password === undefined) {
    const password = loadPassword(env, system, options.host, options.port, options.username, options.database);
    if (password !== undefined) options.password = password;
  }
  return options;
}

/// `PgConnectOptions::new_without_pgpass()`: the defaults and the `PG*` environment variables.
export function newWithoutPgpass(env: Env = processEnv, system: PgSystem = SYSTEM): PgConnectOptions {
  const portText = env("PGPORT");
  let port = 5432;
  if (portText !== undefined) {
    try {
      port = Number(parseUnsigned(portText, 65535n));
    } catch {
      port = 5432;
    }
  }
  const options: PgConnectOptions = {
    host: env("PGHOST") ?? defaultHost(port, system),
    port,
    username: env("PGUSER") ?? system.username(),
    sslMode: "prefer",
    statementCacheCapacity: 100,
    extraFloatDigits: "2",
  };
  const hostaddr = env("PGHOSTADDR");
  const address = hostaddr === undefined ? undefined : parseIpAddr(hostaddr);
  if (address !== undefined) options.hostaddr = address;
  setIfDefined(options, "password", env("PGPASSWORD"));
  setIfDefined(options, "database", env("PGDATABASE"));
  const root = env("PGSSLROOTCERT");
  if (root !== undefined) options.sslRootCert = certificateInput(root);
  const cert = env("PGSSLCERT");
  if (cert !== undefined) options.sslClientCert = certificateInput(cert);
  const key = env("PGSSLKEY");
  if (key !== undefined) options.sslClientKey = certificateInput(key);
  const mode = env("PGSSLMODE");
  if (mode !== undefined) {
    try {
      options.sslMode = parseSslMode(mode, false);
    } catch {
      options.sslMode = "prefer";
    }
  }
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

/// `PgSslMode::from_str`. From the URL the error is wrapped twice, as `Error::config(Error::Configuration(…))` is.
function parseSslMode(value: string, nested: boolean): SslMode {
  const mode = value.replace(/[A-Z]/g, (c) => c.toLowerCase());
  switch (mode) {
    case "disable":
    case "allow":
    case "prefer":
    case "require":
    case "verify-ca":
    case "verify-full":
      return mode;
  }
  const inner = `unknown value ${rustDebug(value)} for \`ssl_mode\``;
  throw new PgUrlError(nested ? `error with configuration: ${inner}` : inner);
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

/// Rust's `str::parse` for an unsigned integer up to `max`, with its error texts.
function parseUnsigned(text: string, max: bigint): bigint {
  if (text === "") throw new PgUrlError("cannot parse integer from empty string");
  const digits = text.startsWith("+") ? text.slice(1) : text;
  if (digits === "" || !/^[0-9]+$/.test(digits)) throw new PgUrlError("invalid digit found in string");
  const value = BigInt(digits);
  if (value > max) throw new PgUrlError("number too large to fit in target type");
  return value;
}

/// Rust's `IpAddr::from_str`, returned in its `Display` form; `undefined` where Rust failed.
export function parseIpAddr(text: string): string | undefined {
  const v4 = parseIpv4(text);
  if (v4 !== undefined) return v4.join(".");
  const v6 = parseIpv6(text);
  return v6 === undefined ? undefined : formatIpv6(v6);
}

function parseIpv4(text: string): number[] | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part) || (part.length > 1 && part.startsWith("0"))) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    octets.push(value);
  }
  return octets;
}

/// The `:`-separated groups of one side of `::`, an IPv4 tail as two groups; `undefined` past `room`.
function ipv6Groups(part: string, room: number): number[] | undefined {
  if (part === "") return [];
  const pieces = part.split(":");
  const groups: number[] = [];
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i] as string;
    if (i === pieces.length - 1 && piece.includes(".")) {
      const v4 = parseIpv4(piece);
      if (v4 === undefined) return undefined;
      groups.push(((v4[0] as number) << 8) | (v4[1] as number), ((v4[2] as number) << 8) | (v4[3] as number));
    } else {
      if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return undefined;
      groups.push(parseInt(piece, 16));
    }
  }
  return groups.length > room ? undefined : groups;
}

function parseIpv6(text: string): number[] | undefined {
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  if (halves.length === 1) {
    const groups = ipv6Groups(text, 8);
    return groups !== undefined && groups.length === 8 ? groups : undefined;
  }
  const head = ipv6Groups(halves[0] as string, 7);
  const tail = ipv6Groups(halves[1] as string, 7);
  if (head === undefined || tail === undefined || head.length + tail.length > 7) return undefined;
  return [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail];
}

/// `Ipv6Addr`'s `Display`: IPv4-mapped addresses dotted, the longest run of zero groups (two or more) as `::`.
function formatIpv6(groups: number[]): string {
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const a = groups[6] as number;
    const b = groups[7] as number;
    return `::ffff:${a >> 8}.${a & 0xff}.${b >> 8}.${b & 0xff}`;
  }
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j += 1;
    if (j - i > bestLength) {
      bestStart = i;
      bestLength = j - i;
    }
    i = j;
  }
  if (bestLength < 2) return hexGroups(groups);
  return `${hexGroups(groups.slice(0, bestStart))}::${hexGroups(groups.slice(bestStart + bestLength))}`;
}

function hexGroups(groups: number[]): string {
  return groups.map((g) => g.toString(16)).join(":");
}

/// The value of one hex digit byte, or -1.
function hexValue(byte: number | undefined): number {
  if (byte === undefined) return -1;
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x37;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x57;
  return -1;
}

/// `percent_decode_str`: `%XX` becomes the byte, anything else (a bad escape included) stays.
function percentDecode(text: string): Uint8Array {
  const raw = new TextEncoder().encode(text);
  const out: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const byte = raw[i] as number;
    if (byte === 0x25) {
      const high = hexValue(raw[i + 1]);
      const low = hexValue(raw[i + 2]);
      if (high >= 0 && low >= 0) {
        out.push(high * 16 + low);
        i += 2;
        continue;
      }
    }
    out.push(byte);
  }
  return Uint8Array.from(out);
}

/// `str::from_utf8` with Rust's `Utf8Error` text on failure.
function decodeUtf8(bytes: Uint8Array): string {
  const error = utf8Error(bytes);
  if (error !== undefined) throw new PgUrlError(error);
  return new TextDecoder().decode(bytes);
}

function utf8Error(bytes: Uint8Array): string | undefined {
  let i = 0;
  while (i < bytes.length) {
    const first = bytes[i] as number;
    if (first < 0x80) {
      i += 1;
      continue;
    }
    let width: number;
    let low = 0x80;
    let high = 0xbf;
    if (first >= 0xc2 && first <= 0xdf) width = 2;
    else if (first >= 0xe0 && first <= 0xef) {
      width = 3;
      if (first === 0xe0) low = 0xa0;
      if (first === 0xed) high = 0x9f;
    } else if (first >= 0xf0 && first <= 0xf4) {
      width = 4;
      if (first === 0xf0) low = 0x90;
      if (first === 0xf4) high = 0x8f;
    } else return `invalid utf-8 sequence of 1 bytes from index ${i}`;
    for (let k = 1; k < width; k += 1) {
      const next = bytes[i + k];
      if (next === undefined) return `incomplete utf-8 byte sequence from index ${i}`;
      const lo = k === 1 ? low : 0x80;
      const hi = k === 1 ? high : 0xbf;
      if (next < lo || next > hi) return `invalid utf-8 sequence of ${k} bytes from index ${i}`;
    }
    i += width;
  }
  return undefined;
}

/// Rust's `{:?}` of a string.
function rustDebug(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0) as number;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code === 0) out += "\\0";
    else if (code < 0x20 || code === 0x7f) out += `\\u{${code.toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
}

const FORBIDDEN_HOST = /[\0\t\n\r #/:<>?@[\\\]^|]/;

/// The `url::ParseError` the `url` crate gave for a string the WHATWG parser rejects.
function urlParseError(input: string): string {
  // eslint-disable-next-line no-control-regex
  const text = input.replace(/^[\0- ]+|[\0- ]+$/g, "").replace(/[\t\n\r]/g, "");
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(text);
  if (scheme === null) return "relative URL without a base";
  const special = /^(https?|wss?|ftp|file):$/i.test(scheme[0]);
  let rest = text.slice(scheme[0].length);
  const slashes = special ? /^[/\\]*/.exec(rest)?.[0].length ?? 0 : rest.startsWith("//") ? 2 : 0;
  if (slashes < (special ? 0 : 2)) return "relative URL without a base";
  rest = rest.slice(slashes);
  const end = rest.search(special ? /[/?#\\]/ : /[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const at = authority.lastIndexOf("@");
  const hostPort = at === -1 ? authority : authority.slice(at + 1);
  if (hostPort === "") return "empty host";
  let host: string;
  let port: string | undefined;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1 || parseIpv6(hostPort.slice(1, close)) === undefined) return "invalid IPv6 address";
    host = hostPort.slice(0, close + 1);
    const after = hostPort.slice(close + 1);
    if (after !== "" && !after.startsWith(":")) return "invalid IPv6 address";
    port = after === "" ? undefined : after.slice(1);
  } else {
    const colon = hostPort.indexOf(":");
    host = colon === -1 ? hostPort : hostPort.slice(0, colon);
    port = colon === -1 ? undefined : hostPort.slice(colon + 1);
    if (host === "") return "empty host";
    if (FORBIDDEN_HOST.test(host) || (special && /[%]/.test(host))) return "invalid domain character";
  }
  if (port !== undefined && port !== "" && (!/^[0-9]+$/.test(port) || Number(port) > 65535)) {
    return "invalid port number";
  }
  return special ? "invalid international domain name" : "invalid domain character";
}

/// `load_password`: `PGPASSFILE` first, then `~/.pgpass`.
function loadPassword(
  env: Env,
  system: PgSystem,
  host: string,
  port: number,
  username: string,
  database: string | undefined,
): string | undefined {
  const custom = env("PGPASSFILE");
  if (custom !== undefined) {
    const password = loadPasswordFromFile(system, custom, host, port, username, database);
    if (password !== undefined) return password;
  }
  const home = system.homeDir();
  if (home === undefined) return undefined;
  return loadPasswordFromFile(system, join(home, ".pgpass"), host, port, username, database);
}

function loadPasswordFromFile(
  system: PgSystem,
  path: string,
  host: string,
  port: number,
  username: string,
  database: string | undefined,
): string | undefined {
  const bytes = system.readPgpass(path);
  return bytes === undefined ? undefined : loadPasswordFromReader(bytes, host, port, username, database);
}

/// `load_password_from_reader`: the first matching line wins; reading stops at bytes that are not UTF-8.
export function loadPasswordFromReader(
  bytes: Uint8Array,
  host: string,
  port: number,
  username: string,
  database: string | undefined,
): string | undefined {
  let start = 0;
  while (start < bytes.length) {
    let end = bytes.indexOf(0x0a, start);
    end = end === -1 ? bytes.length : end + 1;
    const chunk = bytes.subarray(start, end);
    start = end;
    if (utf8Error(chunk) !== undefined) break;
    let line = new TextDecoder().decode(chunk);
    if (line.startsWith("#")) continue;
    if (line.endsWith("\n")) {
      line = line.slice(0, -1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
    }
    try {
      const password = loadPasswordFromLine(line, host, port, username, database);
      if (password !== undefined) return password;
    } catch (error) {
      pgpassLog.warn(`Malformed line in pgpass file: ${(error as Error).message}`, { line });
    }
  }
  return undefined;
}

/// `load_password_from_line`: `host:port:database:user:password`, `*` matching anything. Throws `Unexpected end of line`.
export function loadPasswordFromLine(
  line: string,
  host: string,
  port: number,
  username: string,
  database: string | undefined,
): string | undefined {
  const first = line.trimEnd()[0];
  if (first === undefined || first === "#") return undefined;
  const cursor = { rest: line };
  const matches =
    matchesNextField(cursor, host) &&
    matchesNextField(cursor, String(port)) &&
    matchesNextField(cursor, database ?? "") &&
    matchesNextField(cursor, username);
  return matches ? unescapePassword(cursor.rest) : undefined;
}

function matchesNextField(cursor: { rest: string }, value: string): boolean {
  const field = findNextField(cursor);
  return field === "*" || field === value;
}

/// `find_next_field`: the text up to the next unescaped `:`, unescaped; `cursor.rest` moves past it.
export function findNextField(cursor: { rest: string }): string {
  const line = cursor.rest;
  let escaping = false;
  let escaped: string | undefined;
  let lastAdded = 0;
  for (let idx = 0; idx < line.length; idx += 1) {
    const c = line[idx];
    if (c === ":" && !escaping) {
      const field = line.slice(0, idx);
      cursor.rest = line.slice(idx + 1);
      return escaped === undefined ? field : escaped + field.slice(lastAdded);
    } else if (c === "\\") {
      escaped ??= "";
      if (escaping) escaped += "\\";
      else escaped += line.slice(lastAdded, idx);
      escaping = !escaping;
      lastAdded = idx + 1;
    } else {
      if (escaping && c !== "\\" && c !== ":") pgpassLog.warn("Superfluous escape in pgpass file");
      escaping = false;
    }
  }
  throw new Error("Unexpected end of line");
}

function unescapePassword(escaped: string): string {
  let result = "";
  for (let i = 0; i < escaped.length; i += 1) {
    const c = escaped[i] as string;
    if (c !== "\\") {
      result += c;
    } else if (i + 1 < escaped.length) {
      const next = escaped[i + 1] as string;
      if (next !== ":" && next !== "\\") pgpassLog.warn("Superfluous escape in pgpass file");
      result += next;
      i += 1;
    } else {
      pgpassLog.warn("Superfluous escape at EOL in pgpass file");
    }
  }
  return result;
}

/// `CertificateInput`'s `Display`: the PEM itself, or `file: <path>`.
export function showCertificate(input: CertificateInput): string {
  return input.kind === "inline" ? input.pem : `file: ${input.path}`;
}

const NON_ALPHANUMERIC = /[^A-Za-z0-9]/gu;

/// `utf8_percent_encode(…, NON_ALPHANUMERIC)`: every byte but ASCII letters and digits as `%XX`.
function encodeNonAlphanumeric(text: string): string {
  return text.replace(NON_ALPHANUMERIC, (ch) =>
    Array.from(new TextEncoder().encode(ch), (b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join(""),
  );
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
  } catch {
    throw new Error(`BUG: generated un-parseable URL ${rustDebug(raw)}; error: ${urlParseError(raw)}`);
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
