import type { Actor } from "./actor.ts";
import { type Executor, JSON_NULL, type Sql, transaction } from "./db.ts";
import { OmzError } from "./error.ts";
import { NIL_UUID, newId } from "./ids.ts";
import { parseJson } from "./json.ts";

/// Appends an entry to `omz.audit_log` and returns its id.
/// Pass the transaction that made the change, so the change and its audit entry commit together.
export async function record(
  conn: Executor,
  actor: Actor,
  action: string,
  target: string,
  data: unknown,
): Promise<string> {
  const id = newId();
  try {
    await conn.unsafe(
      "INSERT INTO omz.audit_log (id, actor_kind, actor_id, action, target, data) VALUES ($1, $2, $3, $4, $5, $6)",
      [id, actor.kind(), actor.person() ?? null, action, target, jsonParam(conn, data)],
    );
  } catch (error) {
    throw OmzError.from(error);
  }
  return id;
}

/// A JSON value bound as `jsonb`, as sqlx binds `serde_json::Value`: `null` is JSON `null`, not SQL NULL.
/// Pass the value itself, never pre-stringified JSON text (that would be stored as a JSON string).
export function jsonParam(conn: Executor, value: unknown): never {
  return conn.json((value === null || value === undefined ? JSON_NULL : value) as never) as never;
}

// Reading the log in commit order.
//
// Audit ids are made before their transaction commits.
// A reader that went by id would miss an entry that commits after a newer one.
// Each entry also records the transaction that wrote it (`xact`).
// A reader takes entries in (xact, id) order, and only those older than the horizon.
// The horizon is the oldest transaction still running in this database: only those can write the log.
// Whatever commits later then lands after its position.

/// A place in the audit log, in the order entries became visible to every reader. Its text is opaque: store it,
/// hand it back to [`readAfter`].
export type AuditPosition = string & { readonly __brand: "AuditPosition" };

/// The settings key whose value changes when [`realign`] renumbers entries restored from another cluster.
export const EPOCH_KEY = "audit.epoch";

const EPOCH_SQL = `(SELECT value #>> '{}' FROM omz.settings WHERE key = '${EPOCH_KEY}')`;

/**
 * The horizon as a CTE `horizon(h, snap)`: the oldest transaction of the statement's snapshot that may still write
 * here, or the snapshot's end when there is none.
 * A transaction known to run in another database of the cluster is left out; one that cannot be placed counts.
 * `backend_xid` is the low 32 bits of the transaction id; every role can read it and the database name.
 */
const HORIZON_CTE =
  "horizon AS (SELECT COALESCE((SELECT min(x) FROM pg_snapshot_xip(now.snap) AS x " +
  "WHERE (x::text::numeric % 4294967296) NOT IN (" +
  "SELECT backend_xid::text::numeric FROM pg_stat_activity " +
  "WHERE backend_xid IS NOT NULL AND datname IS DISTINCT FROM current_database() " +
  "UNION ALL SELECT transaction::text::numeric FROM pg_prepared_xacts " +
  "WHERE database IS DISTINCT FROM current_database())), pg_snapshot_xmax(now.snap)) AS h, now.snap " +
  "FROM (SELECT pg_current_snapshot() AS snap) AS now)";

/// What a position holds: the epoch, the entry's transaction and id, the snapshot it started from,
/// and an id to resume from after a restore.
interface Place {
  e: string | null;
  x: string;
  i: string;
  s: string | null;
  r: string;
}

/**
 * The position of now, as a SQL expression to use inside another statement.
 * Every entry that statement can see is before it, and every other entry after it.
 */
export const POSITION_NOW_SQL =
  `(SELECT json_build_object('e', ${EPOCH_SQL}, 'x', pg_snapshot_xmin(now.snap)::text, 'i', '${NIL_UUID}', ` +
  `'s', now.snap::text, 'r', COALESCE((SELECT id FROM omz.audit_log ORDER BY id DESC LIMIT 1), '${NIL_UUID}'))` +
  "::text FROM (SELECT pg_current_snapshot() AS snap) AS now)";

/** The position of now: entries visible at this moment are before it, every other one after it. */
export async function positionNow(conn: Executor): Promise<AuditPosition> {
  const [row] = await query(conn, `SELECT ${POSITION_NOW_SQL} AS position`, []);
  return String(row?.["position"]) as AuditPosition;
}

/** The position right after the entry `id`, for a reader that kept the id of the last entry it took. */
export function legacyPosition(id: string): AuditPosition {
  return encode({ e: null, x: "0", i: id, s: null, r: id });
}

/// The id of the entry `position` comes right after, or `null` for a position of now (no entry was read for it).
export function positionEntry(position: AuditPosition): string | null {
  const place = decode(position);
  return place.i === NIL_UUID ? null : place.i;
}

/// The position right after the entry `id`, for a reader that kept only that id (v0.2.5's events cursor).
/// It names the entry's transaction too, so entries of earlier transactions stay behind it.
/// [`legacyPosition`] would place every entry written since migration 1001 after it.
/// When the entry is gone, it falls back to that.
export async function positionAfter(conn: Executor, id: string): Promise<AuditPosition> {
  const [row] = await query(conn, `SELECT xact::text AS xact, ${EPOCH_SQL} AS e FROM omz.audit_log WHERE id = $1`, [id]);
  if (row === undefined) return legacyPosition(id);
  const epoch = (row["e"] as string | null | undefined) ?? null;
  return encode({ e: epoch, x: String(row["xact"]), i: id, s: null, r: id });
}

/** One entry as [`readAfter`] returns it, with the position right after it. */
export interface AuditEntry {
  id: string;
  at: string;
  action: string;
  target: string;
  data: unknown;
  position: AuditPosition;
}

/**
 * Up to `limit` entries with one of `actions` after `position`, oldest first in commit order.
 * An entry newer than a transaction still running in this database waits until that one ends.
 * That way, nothing that commits later lands before an entry already read.
 * Such a wait loses nothing. [`heldBack`] names the transaction.
 */
export async function readAfter(
  conn: Executor,
  position: AuditPosition,
  actions: readonly string[],
  limit: number,
): Promise<AuditEntry[]> {
  const [current] = await query(conn, `SELECT ${EPOCH_SQL} AS e`, []);
  const epoch = (current?.["e"] as string | null | undefined) ?? null;
  let place = decode(position);
  // Positions from before a restore resume by id: every entry from then on is numbered 0.
  if (place.x !== "0" && place.e !== epoch) place = { e: epoch, x: "0", i: place.r, s: null, r: place.r };
  const rows = await query(
    conn,
    `WITH ${HORIZON_CTE} SELECT id, at, action, target, data::text AS data, xact::text AS xact ` +
      "FROM omz.audit_log, horizon WHERE (xact, id) > ($1::xid8, $2::uuid) AND xact < horizon.h " +
      "AND ($3::pg_snapshot IS NULL OR xact >= pg_snapshot_xmax($3::pg_snapshot) " +
      "OR NOT pg_visible_in_snapshot(xact, $3::pg_snapshot)) " +
      "AND action = ANY($4::text[]) ORDER BY xact, id LIMIT $5",
    [place.x, place.i, place.s, [...actions], limit],
  );
  const until = place.s === null ? null : BigInt(place.s.split(":")[1] ?? "0");
  return rows.map((row) => {
    const id = String(row["id"]);
    const xact = String(row["xact"]);
    const since = until !== null && BigInt(xact) < until ? place.s : null;
    return {
      id,
      at: String(row["at"]),
      action: String(row["action"]),
      target: String(row["target"]),
      data: parseJson(String(row["data"])),
      position: encode({ e: epoch, x: xact, i: id, s: since, r: id }),
    };
  });
}

/** The open transaction that keeps committed entries waiting, as [`heldBack`] finds it. */
export interface Holder {
  /** Its transaction id. */
  xact: string;
  /** Its backend, when `pg_stat_activity` shows it. */
  pid: number | null;
  /** How long it has been open, when this role may see that. */
  seconds: number | null;
}

/** The transaction of this database that keeps committed entries waiting, or `null` when none waits. */
export async function heldBack(conn: Executor): Promise<Holder | null> {
  const [row] = await query(
    conn,
    `WITH ${HORIZON_CTE} SELECT horizon.h::text AS xact, a.pid, ` +
      "EXTRACT(EPOCH FROM now() - a.xact_start)::float8 AS seconds FROM horizon " +
      "LEFT JOIN pg_stat_activity a ON a.backend_xid::text::numeric = horizon.h::text::numeric % 4294967296 " +
      "WHERE horizon.h < pg_snapshot_xmax(horizon.snap) " +
      "AND EXISTS (SELECT 1 FROM omz.audit_log WHERE xact > horizon.h) LIMIT 1",
    [],
  );
  if (row === undefined) return null;
  const pid = row["pid"];
  const seconds = row["seconds"];
  return {
    xact: String(row["xact"]),
    pid: typeof pid === "number" ? pid : null,
    seconds: typeof seconds === "number" ? seconds : null,
  };
}

/**
 * Renumbers entries restored from another PostgreSQL cluster whose transactions are ahead of this one's.
 * They get `xact` 0, as entries without a transaction, and a new epoch makes positions resume by id.
 * Runs as the server attaches its database, before anything writes.
 */
export async function realign(sql: Sql): Promise<boolean> {
  return transaction(sql, async (tx) => {
    const [row] = await query(
      tx,
      "SELECT max(xact) >= pg_snapshot_xmax(pg_current_snapshot()) AS ahead FROM omz.audit_log",
      [],
    );
    if (row?.["ahead"] !== true) return false;
    await query(tx, "UPDATE omz.audit_log SET xact = '0' WHERE xact <> '0'", []);
    await query(
      tx,
      "INSERT INTO omz.settings (key, value) VALUES ($1, to_jsonb($2::text)) " +
        "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
      [EPOCH_KEY, newId()],
    );
    return true;
  });
}

function encode(place: Place): AuditPosition {
  return JSON.stringify(place) as AuditPosition;
}

function decode(position: AuditPosition): Place {
  let value: unknown;
  try {
    value = JSON.parse(position);
  } catch (error) {
    throw OmzError.db(error);
  }
  const v = value as Partial<Place> | null;
  if (v === null || !isText(v.x) || !isText(v.i) || !isText(v.r) || !(v.s === null || isText(v.s))) {
    throw OmzError.db(new Error("not an audit position"));
  }
  return { e: isText(v.e) ? v.e : null, x: v.x, i: v.i, s: v.s ?? null, r: v.r };
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}

async function query(conn: Executor, text: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  try {
    return (await conn.unsafe(text, params as never[])) as unknown as Record<string, unknown>[];
  } catch (error) {
    throw OmzError.from(error);
  }
}
