import { readFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";

import postgres from "postgres";

import { OmzError, RowNotFound } from "./error.ts";
import {
  addOptions,
  type CertificateInput,
  type PgConnectOptions,
  parsePgUrl,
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

/// Pool options include sqlx's startup settings and `search_path = omz`.
/// Parsers match Rust values: `timestamptz` uses chrono's `DateTime<Utc>` text.
/// `timestamp` uses `NaiveDateTime` text; `date` uses `NaiveDate` text such as `2026-12-19`.
/// `int8` uses [`int8`]. JSON and JSONB use serde_json-like values with sorted keys and exact integers above 2^53.
/// `parseJsonLossless` handles those JSON values. Arrays parse element by element.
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

/// Common array serializers and parsers register before the first query on each connection.
/// postgres.js otherwise learns array types after a round trip.
/// Its default handlers misidentify `bool[]`, mishandle `bytea[]`, and parse SQL NULL as text.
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

/// A plain JS array's first non-null element selects its array OID when its type is known.
/// Booleans use `bool[]`, bigints use `int8[]`, dates use `timestamptz[]`, and byte arrays use `bytea[]`.
/// Unknown element types return 0, letting the server infer the type from a cast, `ANY`, or a column.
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

  /// Work that still uses the pool after its request answered (a module's background pushes), ended before close.
  private readonly closing: Array<() => Promise<void>> = [];

  /// Runs `hook` when the pool closes, before any connection ends. The hook bounds its own wait.
  beforeClose(hook: () => Promise<void>): void {
    this.closing.push(hook);
  }

  /// Ends the work registered with [`beforeClose`], then closes every connection,
  /// waiting up to `timeoutSeconds` for running queries.
  async close(timeoutSeconds = 5): Promise<void> {
    await Promise.allSettled(this.closing.splice(0).map((hook) => Promise.resolve().then(hook)));
    await this.sql.end({ timeout: timeoutSeconds });
  }
}

/// Runs `fn` in a transaction and rolls back if `fn` throws.
/// The rejected call preserves the error thrown by `fn`.
/// postgres.js may otherwise surface a caught statement error instead of the handler's domain error.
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

/// Builds postgres.js options from parsed URL fields, sqlx startup parameters, and TLS negotiation.
/// The raw URL query is excluded because postgres.js treats it as session settings.
/// TLS comes from `sslOption`. Unreadable or unusable certificates and keys cause an error.
///
/// Aborting `signal` drops the client connection, as a dropped Rust connect future does.
/// The socket closes immediately during TCP, SSLRequest, TLS, startup, or a running query; no replacement opens.
/// `sql.end({ timeout: 0 })` rejects waiting operations.
/// A handshaking socket remains open until postgres.js's connect timer expires.
/// Give each client its own signal.
export function clientOptions(
  options: PgConnectOptions,
  signal?: AbortSignal,
): postgres.Options<Record<string, never>> {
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
    ssl: sslOption(options),
    // Always the `SSLRequest` sqlx sent, whatever `PGSSLNEGOTIATION` says.
    sslnegotiation: null,
    connection,
    socket: () => dial(options, signal),
  } as unknown as postgres.Options<Record<string, never>>;
}

/// Maps sqlx's `sslmode` to postgres.js's `ssl`. `disable` and `allow` skip TLS.
/// `prefer` and `require` accept any server certificate.
/// `prefer` falls back to plaintext when TLS is declined; `require` fails.
/// `verify-ca` checks bundled Mozilla roots and `sslrootcert`, not Bun's OS trust directory.
/// `verify-full` also checks the URL hostname, including when `hostaddr` is dialed.
/// TLS modes use any supplied client certificate.
function sslOption(options: PgConnectOptions): postgres.Options<Record<string, never>>["ssl"] {
  const mode = options.sslMode;
  if (mode === "disable" || mode === "allow") return false;
  const client: tls.ConnectionOptions = {};
  if (options.sslClientCert !== undefined) client.cert = pemText(options.sslClientCert);
  if (options.sslClientKey !== undefined) client.key = pemText(options.sslClientKey);
  // sqlx refused a certificate without its key and the reverse; Bun would quietly drop the lone half.
  if ((client.cert === undefined) !== (client.key === undefined)) {
    throw new Error("user auth key and certs must be given together");
  }
  let ssl: tls.ConnectionOptions;
  if (mode === "prefer" || mode === "require") {
    if (client.cert === undefined) return mode;
    // postgres.js `prefer` cannot send a client certificate.
    // A supplied certificate requires TLS except over a Unix socket.
    // PostgreSQL does not offer TLS on Unix sockets, so `prefer` uses plaintext as sqlx did.
    if (mode === "prefer" && socketPath(options) !== undefined) return false;
    // v0.2.5 (sqlx sslmode require/prefer) encrypted without verifying the server certificate; same here.
    ssl = { ...client, rejectUnauthorized: false };
  } else {
    const name = strippedHost(options);
    const roots = options.sslRootCert === undefined ? [] : [pemText(options.sslRootCert)];
    ssl = {
      ...client,
      ca: [...tls.rootCertificates, ...roots],
      rejectUnauthorized: true,
      checkServerIdentity:
        mode === "verify-ca" ? () => undefined : (_dialed, cert) => tls.checkServerIdentity(name, cert),
    };
  }
  // postgres.js lets certificate and key errors from `tls.connect` escape its handshake as unhandled errors.
  // Bun's `tls.createSecureContext` check makes failures part of this call.
  tls.createSecureContext(ssl);
  return ssl;
}

/// A certificate or key of the URL: the PEM given inline, or the file read now.
function pemText(input: CertificateInput): string {
  return input.kind === "inline" ? input.pem : readFileSync(input.path, "utf8");
}

/// A connection uses a Unix socket when configured, or TCP to `hostaddr` when provided and otherwise to the host.
/// postgres.js sends `SSLRequest` and performs the TLS handshake on the socket.
/// SNI uses `socket.host`, the URL's host. Aborting `signal` destroys the socket.
function dial(options: PgConnectOptions, signal: AbortSignal | undefined): net.Socket {
  signal?.throwIfAborted();
  const path = socketPath(options);
  const host = strippedHost(options);
  const socket = path ? net.connect(path) : net.connect({ host: options.hostaddr ?? host, port: options.port });
  if (path === undefined) Object.assign(socket, { host, port: options.port });
  if (signal !== undefined) {
    const drop = () => socket.destroy();
    signal.addEventListener("abort", drop, { once: true });
    socket.once("close", () => signal.removeEventListener("abort", drop));
  }
  return socket;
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
