// The installed service modules and their kept secrets, in `omz.services_modules` and `omz.services_secrets`.
//
// Functions take any `Executor` (pool, reserved connection or transaction) where Rust took `impl PgExecutor`,
// and the `AppState` where Rust did. Database failures are thrown as `OmzError` (Rust's `Error::Database`).
//
// `Row` keeps Rust field names (`snake_case`), which are the column names. Its methods are `rowStatus`,
// `rowPort` and `rowAccess`.
//
// Core's pool returns JSON/JSONB columns as `serde_json::Value`, with `1.0` preserved as an `F64`.
// A stored `1.0` in `openapi` is written back as `1.0`, as `Json<Value>` did.
// One difference: JSON `null` in `openapi` reads as SQL `NULL`. Rust returned `Some(Value::Null)`.
// Nothing stores JSON `null`, since `refresh_openapi` only keeps documents that `openapi::parse` accepts.

import { z } from "zod";

import {
  type AppState,
  audit,
  type AuditPosition,
  deserializeJsonText,
  type Executor,
  fromValue,
  jsonParam,
  jsonText,
  logger,
  ModuleState,
  OmzError,
  optional,
  query,
  serde,
  string,
} from "../../core/index.ts";
import { decrypt, encrypt, randomHex } from "./crypto.ts";
import type { Access } from "./database.ts";
import { type Manifest, ManifestSchema, manifestOf, serializeManifest } from "./manifest.ts";

const log = logger("omz_services::store");

/** The secret that holds the service's database password. */
export const DB_PASSWORD = "OMZ_DB_PASSWORD";
/** The secret that holds the service's `OMZ_MODULE_TOKEN`. */
export const MODULE_TOKEN = "OMZ_MODULE_TOKEN";
/**
 * Marks a module whose stored manifest or secrets have not run yet: an update or a secret change made while it
 * was off. It is kept with the module's secrets, so a purge drops it, and v0.2.5 never reads it.
 */
export const DEPLOY_PENDING = "OMZ_DEPLOY_PENDING";

/** Where a manifest came from, so `update` can read it again (serde: tag `kind`, content `value`). */
export type Source =
  /** Sent in the request body. */
  | { kind: "inline" }
  /** Fetched from an `http(s)` URL. */
  | { kind: "url"; value: string }
  /** Read from `/omz-module.json` inside an image. */
  | { kind: "image"; value: string };

/** The `Source` variants under their Rust names. */
export const Source = {
  Inline: Object.freeze({ kind: "inline" }) as Source,
  Url: (value: string): Source => ({ kind: "url", value }),
  Image: (value: string): Source => ({ kind: "image", value }),
} as const;

/**
 * `Source` as serde reads it: adjacently tagged (`kind`, `value`), the unit variant taking a missing or `null`
 * `value`. Read through core's serde layer ([`readSource`]).
 */
export const SourceSchema = serde(
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("inline") }),
    z.object({ kind: z.literal("url"), value: string() }),
    z.object({ kind: z.literal("image"), value: string() }),
  ]),
  { tag: "kind", content: "value", name: "Source" },
);

/** `serde_json::from_slice::<Source>` of a `source` column (`Json<Source>`): throws core's `SerdeError`. */
export function readSource(value: unknown): Source {
  const read = deserializeJsonText(jsonText(value), SourceSchema);
  return read.kind === "inline" ? Source.Inline : { kind: read.kind, value: read.value };
}

/** The JSON serde wrote for a `Source`: `{"kind":"inline"}` or `{"kind":"url","value":…}`. */
export function serializeSource(source: Source): Record<string, unknown> {
  return source.kind === "inline" ? { kind: "inline" } : { kind: source.kind, value: source.value };
}

/** What the service is doing. */
export type Status = "installing" | "running" | "unhealthy" | "stopped" | "failed";

export const STATUSES: readonly Status[] = ["installing", "running", "unhealthy", "stopped", "failed"];

/** `Status::as_str`. */
export function statusAsStr(status: Status): string {
  return status;
}

/** `Status::parse`: an unknown text reads as `failed`. */
export function statusParse(text: string): Status {
  switch (text) {
    case "installing":
    case "running":
    case "unhealthy":
    case "stopped":
      return text;
    default:
      return "failed";
  }
}

/** One row of `omz.services_modules`. */
export interface Row {
  id: string;
  manifest: Manifest;
  source: Source;
  port: number;
  enabled: boolean;
  /** Read it with [`rowStatus`]. */
  status: string;
  detail: string;
  openapi: unknown | null;
  db_role: string | null;
  service_user: string | null;
  token_key: string | null;
  /** The audit id where v0.2.5 left the module's events; read only when `events_position` is unset. */
  events_cursor: string | null;
  /** Where the module's events go on in the audit log ([`audit.readAfter`]). */
  events_position: AuditPosition | null;
  /** chrono text */
  installed_at: string;
  /** chrono text */
  updated_at: string;
}

/** A row without its API document, which can be large, for work that never reads it. */
export type Lean = Omit<Row, "openapi">;

const LEAN_COLUMNS =
  "id, manifest, source, port, enabled, status, detail, db_role, service_user, " +
  "token_key, events_cursor, events_position, installed_at, updated_at";
const COLUMNS = `${LEAN_COLUMNS}, openapi`;

/** Decodes a raw row as sqlx's `FromRow` did; a column that does not decode is a database error. */
function decodeRow(raw: Record<string, unknown>): Row {
  let manifest: Manifest;
  let source: Source;
  let openapi: unknown | null;
  try {
    manifest = manifestOf(fromValue(ManifestSchema, raw["manifest"]));
    source = readSource(raw["source"]);
    openapi = raw["openapi"] ?? null;
  } catch (error) {
    throw OmzError.db(error);
  }
  return {
    id: raw["id"] as string,
    manifest,
    source,
    port: raw["port"] as number,
    enabled: raw["enabled"] as boolean,
    status: raw["status"] as string,
    detail: raw["detail"] as string,
    openapi,
    db_role: (raw["db_role"] as string | null) ?? null,
    service_user: (raw["service_user"] as string | null) ?? null,
    token_key: (raw["token_key"] as string | null) ?? null,
    events_cursor: (raw["events_cursor"] as string | null) ?? null,
    events_position: (raw["events_position"] as AuditPosition | null) ?? null,
    installed_at: raw["installed_at"] as string,
    updated_at: raw["updated_at"] as string,
  };
}

/** `Row::status`. */
export function rowStatus(row: Pick<Row, "status">): Status {
  return statusParse(row.status);
}

/** The TCP port the service listens on (`Row::port`: 0 when the stored value is out of range). */
export function rowPort(row: Pick<Row, "port">): number {
  return Number.isInteger(row.port) && row.port >= 0 && row.port <= 65_535 ? row.port : 0;
}

/** `Row::access`. */
export function rowAccess(row: Row): Access | null {
  if (!row.manifest.database) return null;
  return row.db_role !== null ? { kind: "own", role: row.db_role } : { kind: "shared" };
}

/** The ids of rows [`all`] left out, each logged once until it reads again. */
const UNREADABLE = new Set<string>();

/**
 * Every module row this release can read, by id.
 * A row that does not decode, such as a manifest written by another release, is left out with one warning.
 * So the other modules keep their health checks, events and permissions. `find` and `get` still fail on it.
 */
export async function all(conn: Executor): Promise<Row[]> {
  return readable(await query(() => conn.unsafe(`SELECT ${COLUMNS} FROM omz.services_modules ORDER BY id`)));
}

/** Every module row as [`all`] reads it, without the API documents: for the background rounds. */
export async function lean(conn: Executor): Promise<Lean[]> {
  const rows = await query(() => conn.unsafe(`SELECT ${LEAN_COLUMNS} FROM omz.services_modules ORDER BY id`));
  return readable(rows).map(({ openapi: _left, ...row }) => row);
}

/** A row without its API document, with whether it has one. */
export type Checked = Lean & { has_openapi: boolean };

/**
 * Every module row as [`lean`] reads it, with whether its API document is stored: for the health checks.
 * The database answers that from the row, so the document itself never travels.
 * A JSON `null` would count as a document, as in Rust; nothing stores one (see the top of this file).
 */
export async function checked(conn: Executor): Promise<Checked[]> {
  const rows = await query(() =>
    conn.unsafe(`SELECT ${LEAN_COLUMNS}, openapi IS NOT NULL AS has_openapi FROM omz.services_modules ORDER BY id`),
  );
  const stored = new Map(rows.map((raw) => [String(raw["id"]), raw["has_openapi"] === true]));
  return readable(rows).map(({ openapi: _left, ...row }) => ({ ...row, has_openapi: stored.get(row.id) === true }));
}

/** The rows that decode; the others are left out as [`all`] says. */
function readable(rows: readonly Record<string, unknown>[]): Row[] {
  const read: Row[] = [];
  for (const raw of rows) {
    const id = String(raw["id"]);
    let row: Row;
    try {
      row = decodeRow(raw);
    } catch (error) {
      if (!UNREADABLE.has(id)) {
        UNREADABLE.add(id);
        const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
        log.warn("a service module's stored row cannot be read; it is left out", { module: id, error: cause });
      }
      continue;
    }
    UNREADABLE.delete(id);
    read.push(row);
  }
  return read;
}

/** An enabled module's stored API document, as the JSON text the database holds. */
export interface Described {
  id: string;
  text: string;
}

/** The stored API documents of the enabled modules, by id. */
export async function described(conn: Executor): Promise<Described[]> {
  const rows = await query(() =>
    conn.unsafe(
      "SELECT id, openapi::text AS text FROM omz.services_modules WHERE enabled AND openapi IS NOT NULL ORDER BY id",
    ),
  );
  return rows.map((raw) => ({ id: raw["id"] as string, text: raw["text"] as string }));
}

export async function find(conn: Executor, id: string): Promise<Row | null> {
  const rows = await query(() => conn.unsafe(`SELECT ${COLUMNS} FROM omz.services_modules WHERE id = $1`, [id]));
  const raw = optional(rows);
  return raw === undefined ? null : decodeRow(raw as Record<string, unknown>);
}

export async function get(conn: Executor, id: string): Promise<Row> {
  const row = await find(conn, id);
  if (row === null) throw OmzError.notFound("service module");
  return row;
}

/** What the proxy needs of a module. */
export type Route = Pick<Row, "id" | "manifest" | "port" | "enabled">;

/** The manifests [`route`] decoded last, by module id, with the hash of the JSON each was read from. */
const ROUTES = new Map<string, { hash: string; manifest: Manifest }>();

/**
 * Module `id` as the proxy needs it, or `null` when none is installed. It never reads the API document.
 * The database compares the manifest's hash with the one decoded last on every call.
 * The manifest itself travels and is decoded again only when it changed, wherever the change came from.
 */
export async function route(conn: Executor, id: string): Promise<Route | null> {
  const known = ROUTES.get(id);
  const rows = await query(() =>
    conn.unsafe(
      "SELECT m.id, m.port, m.enabled, h.hash, CASE WHEN h.hash = $2 THEN NULL ELSE m.manifest END AS manifest " +
        "FROM omz.services_modules m, LATERAL (SELECT encode(sha256(convert_to(m.manifest::text, 'UTF8')), 'hex') " +
        "AS hash) h WHERE m.id = $1",
      [id, known?.hash ?? ""],
    ),
  );
  const raw = optional(rows);
  if (raw === undefined) {
    ROUTES.delete(id);
    return null;
  }
  const hash = raw["hash"] as string;
  let manifest: Manifest;
  if (raw["manifest"] === null && known?.hash === hash) {
    manifest = known.manifest;
  } else {
    try {
      manifest = manifestOf(fromValue(ManifestSchema, raw["manifest"]));
    } catch (error) {
      throw OmzError.db(error);
    }
    ROUTES.set(id, { hash, manifest });
  }
  return { id: raw["id"] as string, manifest, port: raw["port"] as number, enabled: raw["enabled"] as boolean };
}

/** The service whose API prefix owns `path`, as the proxy needs it ([`route`]). */
export async function owning(conn: Executor, path: string): Promise<Route | null> {
  if (!path.startsWith("/api/v1/")) return null;
  const rest = path.slice("/api/v1/".length);
  const id = rest.split("/")[0] ?? rest;
  return route(conn, id);
}

/** Inserts or replaces the row of `manifest`, keeping its enabled state and event cursor. */
export async function save(
  conn: Executor,
  manifest: Manifest,
  source: Source,
  port: number,
  access: Access | null,
): Promise<void> {
  const role = access !== null && access.kind === "own" ? access.role : null;
  await query(() =>
    conn.unsafe(
      "INSERT INTO omz.services_modules (id, name, version, manifest, source, port, db_role) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7) " +
        "ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, version = EXCLUDED.version, " +
        "manifest = EXCLUDED.manifest, source = EXCLUDED.source, port = EXCLUDED.port, " +
        "db_role = EXCLUDED.db_role, updated_at = now()",
      [
        manifest.id,
        manifest.name,
        manifest.version,
        jsonParam(conn, serializeManifest(manifest)),
        jsonParam(conn, serializeSource(source)),
        port,
        role,
      ],
    ),
  );
}

/**
 * Sets a module's status.
 * A subscriber that runs for the first time starts its events here, in the same statement.
 * So a change made right after its install or update reaches it.
 */
export async function setStatus(conn: Executor, id: string, status: Status, detail: string): Promise<void> {
  await query(() =>
    conn.unsafe(
      "UPDATE omz.services_modules SET status = $2, detail = $3, updated_at = now(), " +
        "events_position = CASE WHEN $2 = 'running' AND events_position IS NULL AND events_cursor IS NULL " +
        `AND jsonb_typeof(manifest->'events') = 'object' THEN ${audit.POSITION_NOW_SQL} ELSE events_position END ` +
        "WHERE id = $1",
      [id, statusAsStr(status), detail],
    ),
  );
}

/** Starts the events of a module that has no position yet: what is visible now stays out. */
export async function startPosition(conn: Executor, id: string): Promise<void> {
  await query(() =>
    conn.unsafe(
      `UPDATE omz.services_modules SET events_position = ${audit.POSITION_NOW_SQL} ` +
        "WHERE id = $1 AND events_position IS NULL AND events_cursor IS NULL",
      [id],
    ),
  );
}

export async function setEnabled(conn: Executor, id: string, state: ModuleState): Promise<void> {
  await query(() =>
    conn.unsafe("UPDATE omz.services_modules SET enabled = $2, updated_at = now() WHERE id = $1", [
      id,
      ModuleState.isEnabled(state),
    ]),
  );
}

export async function setOpenapi(conn: Executor, id: string, doc: unknown): Promise<void> {
  await query(() =>
    conn.unsafe("UPDATE omz.services_modules SET openapi = $2 WHERE id = $1", [id, jsonParam(conn, doc)]),
  );
}

/** Forgets the module's API document (SQL `NULL`), for a manifest without one. */
export async function clearOpenapi(conn: Executor, id: string): Promise<void> {
  await query(() => conn.unsafe("UPDATE omz.services_modules SET openapi = NULL WHERE id = $1", [id]));
}

export async function setIdentity(conn: Executor, id: string, user: string, key: string): Promise<void> {
  await query(() =>
    conn.unsafe("UPDATE omz.services_modules SET service_user = $2, token_key = $3 WHERE id = $1", [id, user, key]),
  );
}

/**
 * Sets where a module's events go on: `position`, right after the audit entry `entry`.
 * `events_cursor` keeps `entry` for v0.2.5, so after a rollback it goes on from there too.
 */
export async function setPosition(conn: Executor, id: string, position: AuditPosition, entry: string): Promise<void> {
  await query(() =>
    conn.unsafe("UPDATE omz.services_modules SET events_position = $2, events_cursor = $3 WHERE id = $1", [
      id,
      position,
      entry,
    ]),
  );
}

export async function del(conn: Executor, id: string): Promise<void> {
  await query(() => conn.unsafe("DELETE FROM omz.services_modules WHERE id = $1", [id]));
}

export { del as delete };

/** Ports taken by installed services. */
export async function ports(conn: Executor): Promise<number[]> {
  const rows = await query(() => conn.unsafe("SELECT port FROM omz.services_modules"));
  return rows
    .map((row) => (row as unknown as { port: number }).port)
    .filter((port) => Number.isInteger(port) && port >= 0 && port <= 65_535);
}

/** The kept secret `name` of `module`. */
export async function secret(state: AppState, module: string, name: string): Promise<string | null> {
  const sql = state.db().pool();
  const rows = await query(() =>
    sql.unsafe("SELECT value FROM omz.services_secrets WHERE module = $1 AND name = $2", [module, name]),
  );
  const row = optional(rows);
  if (row === undefined) return null;
  const plain = await decrypt(state, new Uint8Array((row as unknown as { value: Uint8Array }).value));
  // `String::from_utf8_lossy`: bad bytes become U+FFFD and a leading BOM stays.
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(plain);
}

/** Keeps `value` as secret `name` of `module`, sealed with the server key, over any earlier value. */
export async function putSecret(state: AppState, module: string, name: string, value: string): Promise<void> {
  const sealed = await encrypt(state, new TextEncoder().encode(value));
  const sql = state.db().pool();
  await query(() =>
    sql.unsafe(
      "INSERT INTO omz.services_secrets (module, name, value) VALUES ($1, $2, $3) " +
        "ON CONFLICT (module, name) DO UPDATE SET value = EXCLUDED.value",
      [module, name, Buffer.from(sealed)],
    ),
  );
}

/** The kept secret `name`, made from 32 random bytes the first time. */
export async function ensureSecret(state: AppState, module: string, name: string): Promise<string> {
  const found = await secret(state, module, name);
  if (found !== null) return found;
  const value = randomHex(32);
  await putSecret(state, module, name, value);
  return value;
}

export async function deleteSecret(conn: Executor, module: string, name: string): Promise<void> {
  await query(() =>
    conn.unsafe("DELETE FROM omz.services_secrets WHERE module = $1 AND name = $2", [module, name]),
  );
}

/** Notes that `module` must be deployed again when it is turned on ([`DEPLOY_PENDING`]). */
export async function markPending(state: AppState, module: string): Promise<void> {
  await putSecret(state, module, DEPLOY_PENDING, "1");
}

/** Whether `module` changed while it was off and has not been deployed since. */
export async function pending(conn: Executor, module: string): Promise<boolean> {
  const rows = await query(() =>
    conn.unsafe("SELECT 1 FROM omz.services_secrets WHERE module = $1 AND name = $2", [module, DEPLOY_PENDING]),
  );
  return rows.length > 0;
}

/** Forgets [`markPending`] once the module runs what is stored. */
export async function clearPending(conn: Executor, module: string): Promise<void> {
  await deleteSecret(conn, module, DEPLOY_PENDING);
}

/** Deletes every kept secret of `module`, and answers how many there were. */
export async function purgeSecrets(conn: Executor, module: string): Promise<number> {
  const rows = await query(() =>
    conn.unsafe("DELETE FROM omz.services_secrets WHERE module = $1 RETURNING name", [module]),
  );
  return rows.length;
}
