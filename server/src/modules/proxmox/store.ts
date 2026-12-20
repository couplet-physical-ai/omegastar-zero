// The module's tables: enrolled hosts, enrollment codes and open alerts. Settings live in `omz.settings`.
// `timestamptz` columns come out of core's pool as chrono text already.

import { z } from "zod";

import {
  type Executor,
  fromValue,
  jsonParam,
  newId,
  OmzError,
  serde,
  settings as coreSettings,
  string,
  type Sql,
  toDbPrecision,
} from "../../core/index.ts";
import { SettingsSchema, alertKindAsStr, alertKindParse, settingsDefault, settingsWire } from "./model.ts";
import type { Alert, Settings, Severity } from "./model.ts";

const SETTINGS = "proxmox.settings";
const HOST_COLUMNS =
  "id, name, url, cluster, token_id, token_secret, fingerprint, endpoints, " +
  "nodes, added_by, added_at, updated_at, last_seen, last_error";

/** Another node of a cluster the daemon may ask when the enrolled one does not answer. */
export interface Endpoint {
  node: string;
  url: string;
  fingerprint: string | null;
}

export interface HostRow {
  id: string;
  name: string;
  url: string;
  cluster: string | null;
  token_id: string;
  token_secret: Uint8Array;
  fingerprint: string | null;
  endpoints: Endpoint[];
  nodes: string[];
  added_by: string | null;
  added_at: string;
  updated_at: string;
  last_seen: string | null;
  last_error: string | null;
}

/** A host to enroll, or to enroll again with a new token. */
export interface NewHost {
  name: string;
  url: string;
  cluster: string | null;
  token_id: string;
  token_secret: Uint8Array;
  fingerprint: string | null;
  endpoints: Endpoint[];
  nodes: string[];
  added_by: string | null;
}

type Raw = Record<string, unknown>;

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** `Json<Vec<Endpoint>>` as sqlx read the `endpoints` column: serde over the stored JSON. */
const EndpointsSchema = z.array(
  serde(z.object({ node: string(), url: string(), fingerprint: string().nullish() }), { name: "Endpoint" }),
);

/** The stored endpoints; a value serde refuses is sqlx's column decode error, a 500 `db` error. */
function endpointsOf(value: unknown): Endpoint[] {
  try {
    return fromValue(EndpointsSchema, value).map((e) => ({ node: e.node, url: e.url, fingerprint: e.fingerprint ?? null }));
  } catch (error) {
    throw OmzError.db(error);
  }
}

function hostRow(r: Raw): HostRow {
  return {
    id: String(r.id),
    name: String(r.name),
    url: String(r.url),
    cluster: text(r.cluster),
    token_id: String(r.token_id),
    token_secret: r.token_secret as Uint8Array,
    fingerprint: text(r.fingerprint),
    endpoints: endpointsOf(r.endpoints),
    nodes: Array.isArray(r.nodes) ? r.nodes.map(String) : [],
    added_by: text(r.added_by),
    added_at: String(r.added_at),
    updated_at: String(r.updated_at),
    last_seen: text(r.last_seen),
    last_error: text(r.last_error),
  };
}

/** The endpoints as Rust's `Json(&Vec<Endpoint>)` binds them: every key, `null` for a missing fingerprint. */
function endpointsParam(conn: Executor, endpoints: Endpoint[]): never {
  return jsonParam(
    conn,
    endpoints.map((e) => ({ node: e.node, url: e.url, fingerprint: e.fingerprint ?? null })),
  );
}

export async function hosts(sql: Executor): Promise<HostRow[]> {
  const rows = await sql.unsafe(`SELECT ${HOST_COLUMNS} FROM omz.proxmox_hosts ORDER BY name`);
  return rows.map((r) => hostRow(r as Raw));
}

export async function host(sql: Executor, id: string): Promise<HostRow | null> {
  const rows = await sql.unsafe(`SELECT ${HOST_COLUMNS} FROM omz.proxmox_hosts WHERE id = $1`, [id]);
  const row = rows[0];
  return row === undefined ? null : hostRow(row as Raw);
}

const ALLOWED = /^[A-Za-z0-9._-]$/;

/** A name that fits the table's check: the prefix of every id under the host. */
export function cleanName(name: string): string {
  const kept: string[] = [];
  for (const c of name) {
    if (kept.length === 56) break;
    if (ALLOWED.test(c)) kept.push(c);
  }
  const trimmed = kept.join("").replace(/^[._-]+/, "");
  return trimmed === "" ? "pve" : trimmed;
}

/**
 * Saves `next`.
 * An earlier enrollment of the same cluster, or of the same URL for a standalone host, takes the new token
 * and addresses. Otherwise the host is added under its name, with `-2`, `-3`… when that is taken.
 */
export async function saveHost(sql: Executor, next: NewHost): Promise<HostRow> {
  const existing = await sql.unsafe(
    "SELECT id FROM omz.proxmox_hosts " +
      "WHERE ($1::text IS NOT NULL AND cluster = $1) OR ($1::text IS NULL AND cluster IS NULL AND url = $2)",
    [next.cluster, next.url],
  );
  const found = existing[0];
  if (found !== undefined) {
    const rows = await sql.unsafe(
      "UPDATE omz.proxmox_hosts SET url = $2, token_id = $3, token_secret = $4, fingerprint = $5, " +
        `endpoints = $6, nodes = $7, updated_at = now(), last_error = NULL WHERE id = $1 RETURNING ${HOST_COLUMNS}`,
      [
        String((found as Raw).id),
        next.url,
        next.token_id,
        next.token_secret,
        next.fingerprint,
        endpointsParam(sql, next.endpoints),
        next.nodes,
      ],
    );
    const row = rows[0];
    if (row === undefined) throw new Error("no row returned by UPDATE … RETURNING");
    return hostRow(row as Raw);
  }
  const base = cleanName(next.name);
  const insert =
    "INSERT INTO omz.proxmox_hosts (id, name, url, cluster, token_id, token_secret, fingerprint, endpoints, " +
    "nodes, added_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) " +
    `ON CONFLICT (name) DO NOTHING RETURNING ${HOST_COLUMNS}`;
  for (let n = 1; n <= 100; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    const rows = await sql.unsafe(insert, [
      newId(),
      name,
      next.url,
      next.cluster,
      next.token_id,
      next.token_secret,
      next.fingerprint,
      endpointsParam(sql, next.endpoints),
      next.nodes,
      next.added_by,
    ]);
    const row = rows[0];
    if (row !== undefined) return hostRow(row as Raw);
  }
  throw OmzError.conflict("proxmox_name_taken", `every name from ${base} to ${base}-100 is taken`);
}

export async function deleteHost(sql: Sql, id: string): Promise<boolean> {
  return await sql.begin(async (tx) => {
    await tx.unsafe("DELETE FROM omz.proxmox_alerts WHERE host_id = $1", [id]);
    const done = await tx.unsafe("DELETE FROM omz.proxmox_hosts WHERE id = $1", [id]);
    return done.count > 0;
  });
}

/** Records how the last poll of host `id` went. */
export async function touch(
  sql: Executor,
  id: string,
  seen: string | null,
  error: string | null,
  nodes: string[],
): Promise<void> {
  await sql.unsafe(
    "UPDATE omz.proxmox_hosts SET last_seen = COALESCE($2, last_seen), last_error = $3, " +
      "nodes = CASE WHEN cardinality($4::text[]) > 0 THEN $4 ELSE nodes END WHERE id = $1",
    [id, seen === null ? null : toDbPrecision(seen), error, nodes],
  );
}

export async function insertCode(
  sql: Executor,
  hash: Uint8Array,
  by: string | null,
  expiresAt: string,
): Promise<void> {
  await sql.unsafe(
    "INSERT INTO omz.proxmox_enroll_codes (code_hash, created_by, expires_at) VALUES ($1, $2, $3)",
    [hash, by, toDbPrecision(expiresAt)],
  );
}

/** Who made the code, while it is unused and unexpired; null otherwise (Rust `Option<Option<Uuid>>`). */
export async function liveCode(sql: Executor, hash: Uint8Array): Promise<{ createdBy: string | null } | null> {
  const rows = await sql.unsafe(
    "SELECT created_by FROM omz.proxmox_enroll_codes " +
      "WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()",
    [hash],
  );
  const row = rows[0];
  return row === undefined ? null : { createdBy: text((row as Raw).created_by) };
}

/** Uses the code up for `host`; false when it was used or expired meanwhile. */
export async function useCode(sql: Executor, hash: Uint8Array, hostId: string): Promise<boolean> {
  const done = await sql.unsafe(
    "UPDATE omz.proxmox_enroll_codes SET used_at = now(), host_id = $2 " +
      "WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()",
    [hash, hostId],
  );
  return done.count === 1;
}

/** The alerts open when the server last ran, with their host. */
export async function openAlerts(sql: Executor): Promise<[string, Alert][]> {
  const rows = await sql.unsafe(
    "SELECT id, host_id, kind, severity, target, message, since FROM omz.proxmox_alerts ORDER BY since",
  );
  const out: [string, Alert][] = [];
  for (const raw of rows) {
    const row = raw as Raw;
    const kind = alertKindParse(String(row.kind));
    if (kind === null) continue;
    const severity: Severity = row.severity === "critical" ? "critical" : "warning";
    out.push([
      String(row.host_id),
      {
        id: String(row.id),
        severity,
        kind,
        target: String(row.target),
        message: String(row.message),
        since: String(row.since),
      },
    ]);
  }
  return out;
}

export async function saveAlert(sql: Executor, hostId: string, alert: Alert): Promise<void> {
  const severity = alert.severity === "warning" ? "warning" : "critical";
  await sql.unsafe(
    "INSERT INTO omz.proxmox_alerts (id, host_id, kind, severity, target, message, since) " +
      "VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO UPDATE SET message = EXCLUDED.message",
    [alert.id, hostId, alertKindAsStr(alert.kind), severity, alert.target, alert.message, toDbPrecision(alert.since)],
  );
}

export async function dropAlert(sql: Executor, id: string): Promise<void> {
  await sql.unsafe("DELETE FROM omz.proxmox_alerts WHERE id = $1", [id]);
}

export async function settings(sql: Executor): Promise<Settings> {
  // `settings::get::<Settings>`: `serde_json::from_value` of the stored JSON (`1.0` read as an `f64`, `300.0` refused
  // as a `u32`), a 500 `internal_error` when serde refused it.
  return (await coreSettings.get(sql, SETTINGS, SettingsSchema)) ?? settingsDefault();
}

export async function setSettings(sql: Executor, value: Settings): Promise<void> {
  // serde writes the shares as `f64`: `1.0` stays `1.0` in the jsonb.
  await coreSettings.set(sql, SETTINGS, settingsWire(value));
}
