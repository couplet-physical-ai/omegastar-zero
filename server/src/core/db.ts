import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import net from "node:net";
import tls from "node:tls";

import postgres from "postgres";

import { OmzError, RowNotFound } from "./error.ts";
import {
  addOptions,
  type CertificateInput,
  type PgConnectOptions,
  parsePgUrl,
  showCertificate,
  socketPath,
  strippedHost,
} from "./pgurl.ts";
import { jsonText, parseJsonLossless } from "./json.ts";
import { chronoNaive, chronoTimestamp } from "./time.ts";

/// The schema that holds every Omegastar Zero table and the shared migrations table.
export const SCHEMA = "omz";
const CONNECT_TIMEOUT_SECONDS = 10;
const MAX_CONNECTIONS = 16;

/// What the custom `types` of [`poolOptions`] add to the parameters postgres.js's types accept: a `bigint`, bound
/// as `int8` (an `i64` beyond 2^53, as sqlx bound it).
export type DbTypes = { int8: bigint };
/// A postgres.js connection pool.
export type Sql = postgres.Sql<DbTypes>;
/// A transaction, as `db.sql.begin(async (tx) => …)` hands it over.
export type Tx = postgres.TransactionSql<DbTypes>;
/// One connection reserved from the pool, as `await db.sql.reserve()` hands it over.
export type Reserved = postgres.ReservedSql<DbTypes>;
/// Anything a query can run on: the pool, a reserved connection or a transaction (`impl PgExecutor` in Rust).
export type Executor = Sql | Tx | Reserved;
/// One result row.
export type Row = postgres.Row;

const TIMESTAMPTZ = 1184;
const TIMESTAMPTZ_ARRAY = 1185;
const TIMESTAMP = 1114;
const TIMESTAMP_ARRAY = 1115;
const INT8 = 20;
const DATE = 1082;
const JSON_OID = 114;
const JSONB = 3802;

/// Binds JSON `null` (not SQL NULL) to a `json`/`jsonb` parameter, as sqlx bound `serde_json::Value::Null`.
/// [`jsonParam`] uses it for `null`; postgres.js alone would send SQL NULL.
export const JSON_NULL: unique symbol = Symbol.for("omz.jsonNull");

/// The postgres.js options every pool uses: the session settings sqlx sends at startup, `search_path = omz`,
/// and value parsing that matches what the Rust types serialized to:
/// `timestamptz` → chrono's `DateTime<Utc>` text, `timestamp` → `NaiveDateTime` text, `date` → `NaiveDate` text
/// (`2026-12-19`), `int8` → [`int8`], `json`/`jsonb` → a `serde_json::Value`-like value (keys sorted, integers
/// beyond 2^53 exact; see `parseJsonLossless`). Arrays of these parse element-wise.
function keep(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value;
}

/// An `int8` cell as sqlx read an `i64`, exactly: a `number` while it is a safe integer, a `bigint` beyond.
export function int8(raw: string): number | bigint {
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : BigInt(raw);
}

export function poolOptions(): postgres.Options<Record<string, never>> {
  return {
    max: MAX_CONNECTIONS,
    connect_timeout: CONNECT_TIMEOUT_SECONDS,
    idle_timeout: 600,
    max_lifetime: 1800,
    onnotice: () => {},
    transform: { undefined: null },
    connection: {
      DateStyle: "ISO, MDY",
      client_encoding: "UTF8",
      TimeZone: "UTC",
      extra_float_digits: "2",
      search_path: SCHEMA,
    },
    types: {
      timestamptz: {
        to: TIMESTAMPTZ,
        from: [TIMESTAMPTZ],
        serialize: keep,
        parse: (raw: string) => chronoTimestamp(raw),
      },
      timestamp: {
        to: TIMESTAMP,
        from: [TIMESTAMP],
        serialize: keep,
        parse: (raw: string) => chronoNaive(raw),
      },
      int8: {
        to: INT8,
        from: [INT8],
        serialize: (value: unknown) =>
          typeof value === "bigint" || typeof value === "number" ? String(value) : value,
        parse: int8,
      },
      json: {
        to: JSON_OID,
        from: [JSON_OID, JSONB],
        serialize: (value: unknown) => (value === JSON_NULL ? "null" : jsonText(value)),
        parse: (raw: string) => parseJsonLossless(raw),
      },
      date: {
        to: DATE,
        from: [DATE],
        serialize: (value: unknown) => (value instanceof Date ? value.toISOString().slice(0, 10) : value),
        parse: (raw: string) => raw,
      },
      ...arrayTypes(),
    } as unknown as Record<string, never>,
  } as postgres.Options<Record<string, never>>;
}

/// Array oids postgres.js should parse element-wise with the parsers above.
export const ARRAY_TYPES = { TIMESTAMPTZ_ARRAY, TIMESTAMP_ARRAY };

/// Element type names [`arrayParam`] takes, with their element and array oids.
const ELEMENTS = {
  bool: [16, 1000],
  bytea: [17, 1001],
  char: [18, 1002],
  name: [19, 1003],
  int8: [20, 1016],
  int2: [21, 1005],
  int4: [23, 1007],
  text: [25, 1009],
  oid: [26, 1028],
  json: [114, 199],
  float4: [700, 1021],
  float8: [701, 1022],
  cidr: [650, 651],
  inet: [869, 1041],
  bpchar: [1042, 1014],
  varchar: [1043, 1015],
  date: [1082, 1182],
  time: [1083, 1183],
  timestamp: [1114, 1115],
  timestamptz: [1184, 1185],
  interval: [1186, 1187],
  numeric: [1700, 1231],
  timetz: [1266, 1270],
  uuid: [2950, 2951],
  jsonb: [3802, 3807],
} as const;

/// An element type of an array parameter, as Postgres names it (`bool`, `int8`, `uuid`, `jsonb`, …).
export type ElementType = keyof typeof ELEMENTS;

const ARRAY_OF = new Map<number, number>(Object.values(ELEMENTS).map(([element, array]) => [element, array]));

function hex(bytes: Uint8Array): string {
  return `\\x${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex")}`;
}

/// The text of one non-null array element of type `element`, as the scalar parameter would be sent.
function elementText(element: number, value: unknown): string {
  switch (element) {
    case 16:
      return value === true ? "t" : value === false ? "f" : String(value);
    case 114:
    case 3802:
      return value === JSON_NULL ? "null" : jsonText(value);
    case 1082:
      return value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return hex(value);
  return String(value);
}

/// An array literal (`{"a",NULL,"b"}`) for `values`: every element quoted, `null`/`undefined` as `NULL`,
/// nested arrays as further dimensions (except for `json`/`jsonb`, whose arrays are JSON values).
export function arrayLiteral(element: number, values: readonly unknown[]): string {
  const json = element === 114 || element === 3802;
  const parts = values.map((value): string => {
    if (value === null || value === undefined) return "NULL";
    if (Array.isArray(value) && !json) return arrayLiteral(element, value);
    return `"${elementText(element, value).replace(/[\\"]/g, (c) => `\\${c}`)}"`;
  });
  return `{${parts.join(",")}}`;
}

/// Parses an array's text form, `NULL` elements as `null` (postgres.js alone gave the string `"NULL"`).
export function parseArrayText(text: string, element?: (raw: string) => unknown): unknown[] {
  let i = text.startsWith("[") ? text.indexOf("=") + 1 : 0;
  const level = (): unknown[] => {
    i += 1;
    const out: unknown[] = [];
    if (text[i] === "}") {
      i += 1;
      return out;
    }
    for (;;) {
      if (text[i] === "{") {
        out.push(level());
      } else if (text[i] === '"') {
        i += 1;
        let value = "";
        while (i < text.length && text[i] !== '"') {
          if (text[i] === "\\") i += 1;
          value += text[i] ?? "";
          i += 1;
        }
        i += 1;
        out.push(element ? element(value) : value);
      } else {
        let end = i;
        while (end < text.length && text[end] !== "," && text[end] !== "}") end += 1;
        const raw = text.slice(i, end);
        i = end;
        out.push(raw.toUpperCase() === "NULL" ? null : element ? element(raw) : raw);
      }
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      i += 1;
      return out;
    }
  };
  return level();
}

/// The element parsers postgres.js would use (its defaults with the ones of [`poolOptions`] over them).
function elementParser(element: number): ((raw: string) => unknown) | undefined {
  switch (element) {
    case 16:
      return (raw) => raw === "t";
    case 17:
      return (raw) => Buffer.from(raw.slice(2), "hex");
    case 20:
      return int8;
    case 21:
    case 23:
    case 26:
    case 700:
    case 701:
      return (raw) => +raw;
    case 114:
    case 3802:
      return (raw) => parseJsonLossless(raw);
    case 1114:
      return (raw) => chronoNaive(raw);
    case 1184:
      return (raw) => chronoTimestamp(raw);
  }
  return undefined;
}

/// Serializers and parsers for the common array types, registered up front so they hold from the first query
/// of a fresh connection (postgres.js only learns array types after its first round trip) and are never
/// replaced by postgres.js's own, which sent `bool[]` as `bool`, mangled `bytea[]` and read `NULL` as `"NULL"`.
function arrayTypes(): Record<string, unknown> {
  const types: Record<string, unknown> = {};
  for (const [name, [element, array]] of Object.entries(ELEMENTS)) {
    const parser = elementParser(element);
    types[`${name}_array`] = {
      to: array,
      from: [array],
      serialize: (value: unknown) => (Array.isArray(value) ? arrayLiteral(element, value) : value),
      parse: (raw: string) => parseArrayText(raw, parser),
    };
  }
  return types;
}

/// The array oid a plain JS array binds as: from its first non-null element when that says the type
/// (`boolean` → `bool[]`, `bigint` → `int8[]`, `Date` → `timestamptz[]`, `Uint8Array` → `bytea[]`), else 0 so
/// the server infers it from the query (`$1::uuid[]`, `= ANY($1)`, a column).
function inferArrayOid(values: readonly unknown[]): number {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      const nested = inferArrayOid(value);
      if (nested !== -1) return nested;
      continue;
    }
    if (typeof value === "boolean") return 1000;
    if (typeof value === "bigint") return 1016;
    if (value instanceof Date) return 1185;
    if (value instanceof Uint8Array) return 1001;
    return 0;
  }
  return -1;
}

type ParameterClass = new (value: unknown, type: number) => postgres.Parameter<never>;
let parameterClass: ParameterClass | undefined;

/// postgres.js's `Parameter` class, which its package does not export: taken from a client that never connects.
function parameter(value: unknown, type: number): postgres.Parameter<never> {
  if (parameterClass === undefined) {
    const probe = postgres({ max: 1, fetch_types: false, onnotice: () => {} });
    parameterClass = (probe.typed(null as never, 0) as object).constructor as ParameterClass;
  }
  return new parameterClass(value, type);
}

/// Binds `values` as a Postgres array of `elementType` (`Vec<T>` in sqlx), for queries where the server cannot
/// infer the type, such as `unnest($1)`. `null` elements are SQL `NULL`; [`JSON_NULL`] is JSON `null` in `jsonb[]`.
export function arr(values: readonly unknown[], elementType: ElementType): postgres.Parameter<never> {
  return parameter(values, ELEMENTS[elementType][1]);
}

/// [`arr`] with the executor it binds on, for symmetry with `jsonParam(sql, value)`.
export function arrayParam(
  _sql: Executor,
  values: readonly unknown[],
  elementType: ElementType,
): postgres.Parameter<never> {
  return arr(values, elementType);
}

/// A bind value as sqlx bound it: a plain JS array becomes a typed array parameter (see [`inferArrayOid`]).
function bindValue(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  if (value.length > 0 && value[0] instanceof Promise) return value;
  const oid = inferArrayOid(value);
  return parameter(value, oid === -1 ? 0 : oid);
}

/// `sql.array(values, elementOid?)` with the element oid mapped to its array oid up front.
function arrayOf(values: unknown, type?: number): postgres.Parameter<never> {
  const list = Array.isArray(values) ? values : [values];
  if (type !== undefined && type !== 0) return parameter(list, ARRAY_OF.get(type) ?? type);
  const oid = inferArrayOid(list);
  if (oid > 0) return parameter(list, oid);
  const first = list.find((value) => value !== null && value !== undefined);
  return parameter(list, typeof first === "string" || first === undefined ? 1009 : 0);
}

type AnyFn = (...args: unknown[]) => unknown;

/// Wraps a postgres.js client (pool, transaction, savepoint or reserved connection) so plain JS arrays bind as
/// typed arrays in `unsafe(text, params)` and tagged templates, and `array()` types its parameter right.
export function wrapSql<T extends object>(target: T): T {
  return new Proxy(target, {
    apply(fn, thisArg, args: unknown[]) {
      const [first, ...rest] = args;
      if (Array.isArray(first) && Array.isArray((first as { raw?: unknown }).raw)) {
        return Reflect.apply(fn as AnyFn, thisArg, [first, ...rest.map(bindValue)]);
      }
      return Reflect.apply(fn as AnyFn, thisArg, args);
    },
    get(object, property) {
      const value = Reflect.get(object, property, object) as unknown;
      if (typeof value !== "function") return value;
      const original = value as AnyFn;
      switch (property) {
        case "unsafe":
          return (text: unknown, params?: unknown, options?: unknown) =>
            Array.isArray(params)
              ? original(text, params.map(bindValue), options)
              : params === undefined
                ? original(text)
                : original(text, params);
        case "array":
          return (values: unknown, type?: number) => arrayOf(values, type);
        case "begin":
          return (options: unknown, fn?: unknown) =>
            fn === undefined
              ? original((tx: object) => (options as AnyFn)(wrapSql(tx)))
              : original(options, (tx: object) => (fn as AnyFn)(wrapSql(tx)));
        case "savepoint":
          return (name: unknown, fn?: unknown) =>
            fn === undefined
              ? typeof name === "function"
                ? original((sp: object) => (name as AnyFn)(wrapSql(sp)))
                : original(name)
              : original(name, (sp: object) => (fn as AnyFn)(wrapSql(sp)));
        case "reserve":
          return async () => wrapSql((await original()) as object);
      }
      return value;
    },
  });
}

/// The pool of connections to the one Postgres database. Every connection runs with `search_path = omz`.
export class Db {
  private constructor(
    readonly sql: Sql,
    private readonly source: string,
    private readonly parsed: PgConnectOptions,
  ) {}

  /// Connects to `url`, failing when no connection is made within 10 seconds.
  /// The URL is read as sqlx read it ([`parsePgUrl`]): `PG*` variables, `.pgpass`, `sslmode` and the rest.
  static async connect(url: string): Promise<Db> {
    let parsed: PgConnectOptions;
    let sql: Sql;
    try {
      parsed = parsePgUrl(url);
      sql = wrapSql(postgres(clientOptions(parsed))) as unknown as Sql;
    } catch (error) {
      throw OmzError.db(error);
    }
    try {
      await sql`SELECT 1`;
    } catch (error) {
      await sql.end({ timeout: 0 }).catch(() => {});
      throw OmzError.db(error);
    }
    return new Db(sql, url, parsed);
  }

  /// The pool itself, as `Db::pool()` in Rust.
  pool(): Sql {
    return this.sql;
  }

  /// The URL this pool was opened with, as given.
  url(): string {
    return this.source;
  }

  /// The URL as sqlx read it.
  connectOptions(): PgConnectOptions {
    return structuredClone(this.parsed);
  }

  /// Runs `fn` in a transaction; see [`transaction`].
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return transaction(this.sql, fn);
  }

  /// Closes every connection, waiting up to `timeoutSeconds` for running queries.
  async close(timeoutSeconds = 5): Promise<void> {
    await this.sql.end({ timeout: timeoutSeconds });
  }
}

/// `sql.begin(fn)`, except that when `fn` throws, the transaction rolls back and the call rejects with what `fn`
/// threw. postgres.js alone may reject with a statement error `fn` had caught (and turned into, say, a domain
/// error), where Rust's `?` returned the handler's own error.
export async function transaction<T>(sql: Sql, fn: (tx: Tx) => Promise<T>): Promise<T> {
  let failure: { error: unknown } | undefined;
  try {
    return (await sql.begin(async (tx) => {
      try {
        return await fn(tx);
      } catch (error) {
        failure = { error };
        throw error;
      }
    })) as T;
  } catch (error) {
    if (failure !== undefined) throw failure.error;
    throw error;
  }
}

/// The postgres.js options for `options`: the parsed fields (never the raw URL, whose query postgres.js would send
/// as session settings), the startup parameters sqlx sent, and a socket that negotiates TLS as sqlx did.
export function clientOptions(options: PgConnectOptions): postgres.Options<Record<string, never>> {
  const base = poolOptions();
  // `PgConnectOptions::from_str(url)?.options([("search_path", SCHEMA)])`.
  const startup = addOptions({ ...options }, [["search_path", SCHEMA]]).options;
  const connection: Record<string, string> = { ...(base.connection as Record<string, string>) };
  if (options.extraFloatDigits !== undefined) connection["extra_float_digits"] = options.extraFloatDigits;
  else delete connection["extra_float_digits"];
  // postgres.js drops empty values; an unset name must not become its default `postgres.js`.
  connection["application_name"] = options.applicationName ?? "";
  if (startup !== undefined) connection["options"] = startup;
  const path = socketPath(options);
  return {
    ...base,
    host: [path ?? strippedHost(options)],
    port: [options.port],
    path: path ?? "",
    user: options.username,
    pass: () => options.password ?? "",
    database: options.database ?? options.username,
    ssl: false,
    connection,
    socket: () => openSocket(options),
  } as unknown as postgres.Options<Record<string, never>>;
}

const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);

/// `sqlx::Error::Tls`, displayed as sqlx displays it.
class TlsError extends Error {
  constructor(message: string) {
    super(`error occurred while attempting to establish a TLS connection: ${message}`);
    this.name = "TlsError";
  }
}

/// Opens one connection's socket as sqlx's `PgStream::connect` did: the Unix socket or TCP to `hostaddr` (else
/// the host), then for every mode but `disable`/`allow` an `SSLRequest`. `prefer` stays in plain text when the
/// server answers `N`; `require` and the `verify-*` modes fail then. `prefer`/`require` accept any certificate,
/// `verify-ca` checks the chain (Mozilla roots plus `sslrootcert`) but not the name, `verify-full` checks both.
export async function openSocket(options: PgConnectOptions): Promise<net.Socket> {
  const path = socketPath(options);
  const socket = path
    ? net.connect(path)
    : net.connect({ host: options.hostaddr ?? strippedHost(options), port: options.port });
  const timer = setTimeout(
    () => socket.destroy(new Error("pool timed out while waiting for an open connection")),
    CONNECT_TIMEOUT_SECONDS * 1000,
  );
  try {
    await settle<void>(socket, { connect: () => undefined });
    if (options.sslMode === "disable" || options.sslMode === "allow") return socket;
    socket.write(SSL_REQUEST);
    const answer = await settle<number | undefined>(socket, {
      data: (chunk) => (chunk as Buffer)[0],
      end: () => undefined,
    });
    if (answer === undefined) throw new Error("error communicating with database: unexpected end of file");
    if (answer === 0x4e) {
      if (options.sslMode === "prefer") return socket;
      throw new TlsError("server does not support TLS");
    }
    if (answer !== 0x53) {
      throw new Error(
        `encountered unexpected or invalid data: unexpected response from SSLRequest: 0x${answer.toString(16).padStart(2, "0")}`,
      );
    }
    return await upgrade(socket, options);
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function certificateBytes(input: CertificateInput): string {
  return input.kind === "inline" ? input.pem : readFileSync(input.path, "utf8");
}

/// The TLS handshake over `socket`, with sqlx's verification rules for `options.sslMode`.
async function upgrade(socket: net.Socket, options: PgConnectOptions): Promise<net.Socket> {
  const host = strippedHost(options);
  const settings: tls.ConnectionOptions = { socket, host, minVersion: "TLSv1.2" };
  if (net.isIP(host) === 0) settings.servername = host;
  const cert = options.sslClientCert;
  const key = options.sslClientKey;
  if ((cert === undefined) !== (key === undefined)) {
    throw new Error("error with configuration: user auth key and certs must be given together");
  }
  if (cert !== undefined && key !== undefined) {
    settings.cert = certificateBytes(cert);
    settings.key = certificateBytes(key);
  }
  if (options.sslMode === "prefer" || options.sslMode === "require") {
    settings.rejectUnauthorized = false;
  } else {
    const ca = [...tls.rootCertificates];
    if (options.sslRootCert !== undefined) {
      const pem = certificateBytes(options.sslRootCert);
      const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
      for (const block of blocks) {
        try {
          void new crypto.X509Certificate(block);
        } catch {
          throw new TlsError(`Invalid certificate ${showCertificate(options.sslRootCert)}`);
        }
      }
      ca.push(...blocks);
    }
    settings.ca = ca;
    settings.rejectUnauthorized = true;
    if (options.sslMode === "verify-ca") settings.checkServerIdentity = () => undefined;
  }
  const secure = tls.connect(settings);
  try {
    await settle<void>(secure, { secureConnect: () => undefined });
  } catch (error) {
    secure.destroy();
    throw new TlsError((error as Error).message);
  }
  return secure;
}

/// Waits for the first of `events` (or `error`) on `socket`, then removes every listener it added.
function settle<T>(socket: net.Socket, events: Record<string, (value: unknown) => T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const handlers: [string, (value: unknown) => void][] = [];
    const done = () => {
      for (const [event, handler] of handlers) socket.off(event, handler);
    };
    for (const [event, map] of Object.entries(events)) {
      handlers.push([event, (value) => (done(), resolve(map(value)))]);
    }
    handlers.push(["error", (error) => (done(), reject(error as Error))]);
    for (const [event, handler] of handlers) socket.on(event, handler);
  });
}

/// The first row, or [`RowNotFound`] (`fetch_one` in sqlx), which answers 404 `not_found`.
export function one<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw OmzError.db(new RowNotFound());
  return row;
}

/// The first row or `undefined` (`fetch_optional` in sqlx).
export function optional<T>(rows: readonly T[]): T | undefined {
  return rows[0];
}

/// Runs a query and maps a failure to `OmzError.db`, so callers that catch errors see the Rust variant.
export async function query<T extends readonly unknown[]>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw OmzError.from(error);
  }
}
