// Room records in `omz.meet_rooms`. A Jitsi room exists only while people are in it;
// the record keeps its name, title, schedule and guest setting between calls.

import { type Executor, newId, OmzError, sqlState } from "../../core/index.ts";

const COLUMNS = "id, slug, title, created_by, guests_allowed, starts_at, ends_at, created_at, updated_at";

/** A row of `omz.meet_rooms`; timestamps are chrono's `DateTime<Utc>` text. */
export interface RoomRow {
  id: string;
  slug: string;
  title: string;
  created_by: string;
  guests_allowed: boolean;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface NewRoom {
  slug: string;
  title: string;
  created_by: string;
  guests_allowed: boolean;
  starts_at: string | null;
  ends_at: string | null;
}

/**
 * Fields to change. `undefined` leaves a field; for the times, `null` clears it
 * (Rust `Some(None)`).
 */
export interface Patch {
  title?: string | undefined;
  guests_allowed?: boolean | undefined;
  starts_at?: string | null | undefined;
  ends_at?: string | null | undefined;
}

/** What a room name refers to. */
export type Named =
  | { kind: "Room"; room: RoomRow }
  /** Only deleted records have this name: joining is refused. */
  | { kind: "Deleted" }
  /** No record, such as a call that chat's video button started. */
  | { kind: "Unknown" };

/** The `status` filter of the room list. */
export type When = "scheduled" | "ended" | "live";
export const When = {
  Scheduled: "scheduled",
  Ended: "ended",
  /** Rooms with people in them now, by name. */
  Live: "live",
} as const satisfies Record<string, When>;

function row(value: Record<string, unknown>): RoomRow {
  return {
    id: value["id"] as string,
    slug: value["slug"] as string,
    title: value["title"] as string,
    created_by: value["created_by"] as string,
    guests_allowed: value["guests_allowed"] as boolean,
    starts_at: (value["starts_at"] as string | null) ?? null,
    ends_at: (value["ends_at"] as string | null) ?? null,
    created_at: value["created_at"] as string,
    updated_at: value["updated_at"] as string,
  };
}

async function run(
  conn: Executor,
  text: string,
  params: unknown[],
): Promise<Record<string, unknown>[]> {
  try {
    return [...((await conn.unsafe(text, params as never[])) as unknown as Record<string, unknown>[])];
  } catch (error) {
    throw OmzError.from(error);
  }
}

export async function insert(conn: Executor, room: NewRoom): Promise<RoomRow> {
  let rows: readonly Record<string, unknown>[];
  try {
    rows = (await conn.unsafe(
      `INSERT INTO omz.meet_rooms (id, slug, title, created_by, guests_allowed, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLUMNS}`,
      [newId(), room.slug, room.title, room.created_by, room.guests_allowed, room.starts_at, room.ends_at],
    )) as unknown as Record<string, unknown>[];
  } catch (error) {
    // `slug_taken`: a unique violation is another live room with this name.
    if (sqlState(error) === "23505") {
      throw OmzError.conflict("slug_taken", "another meeting already has this name");
    }
    throw OmzError.from(error);
  }
  const first = rows[0];
  if (first === undefined) throw OmzError.from(new Error("INSERT … RETURNING gave no row"));
  return row(first);
}

export async function get(conn: Executor, id: string): Promise<RoomRow | null> {
  const rows = await run(conn, `SELECT ${COLUMNS} FROM omz.meet_rooms WHERE id = $1 AND deleted_at IS NULL`, [id]);
  const first = rows[0];
  return first === undefined ? null : row(first);
}

export async function named(conn: Executor, slug: string): Promise<Named> {
  const live = await run(
    conn,
    `SELECT ${COLUMNS} FROM omz.meet_rooms WHERE slug = $1 AND deleted_at IS NULL`,
    [slug],
  );
  const first = live[0];
  if (first !== undefined) {
    return { kind: "Room", room: row(first) };
  }
  const deleted = await run(
    conn,
    "SELECT EXISTS (SELECT 1 FROM omz.meet_rooms WHERE slug = $1 AND deleted_at IS NOT NULL)",
    [slug],
  );
  return deleted[0]?.["exists"] === true ? { kind: "Deleted" } : { kind: "Unknown" };
}

/** Filters and keyset of a list. */
export interface Filter {
  when: When | null;
  /** chrono text of the time the list is for. */
  now: string;
  /** Room names with people in them, for `When.Live`. */
  live: string[];
  /** `(created_at, id)` of the last row of the previous page. */
  after: [string, string] | null;
  fetch: number;
}

/** Rooms, newest first. */
export async function list(conn: Executor, filter: Filter): Promise<RoomRow[]> {
  const [afterAt, afterId] = filter.after ?? [null, null];
  const rows = await run(
    conn,
    `SELECT ${COLUMNS} FROM omz.meet_rooms WHERE deleted_at IS NULL AND ($1::timestamptz IS NULL OR (created_at, id) < ($1, $2)) AND ($3::text IS NULL OR ($3 = 'scheduled' AND starts_at > $4) OR ($3 = 'ended' AND ends_at <= $4) OR ($3 = 'live' AND slug = ANY($5))) ORDER BY created_at DESC, id DESC LIMIT $6`,
    [afterAt, afterId, filter.when, filter.now, conn.array(filter.live), filter.fetch],
  );
  return rows.map(row);
}

export async function update(conn: Executor, id: string, patch: Patch): Promise<RoomRow | null> {
  const rows = await run(
    conn,
    `UPDATE omz.meet_rooms SET title = COALESCE($2, title), guests_allowed = COALESCE($3, guests_allowed), starts_at = CASE WHEN $4 THEN $5 ELSE starts_at END, ends_at = CASE WHEN $6 THEN $7 ELSE ends_at END, updated_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING ${COLUMNS}`,
    [
      id,
      patch.title ?? null,
      patch.guests_allowed ?? null,
      patch.starts_at !== undefined,
      patch.starts_at ?? null,
      patch.ends_at !== undefined,
      patch.ends_at ?? null,
    ],
  );
  const first = rows[0];
  return first === undefined ? null : row(first);
}

/** Marks the room deleted; its name then refuses joins. */
export async function remove(conn: Executor, id: string): Promise<boolean> {
  let done: { count: number };
  try {
    done = (await conn.unsafe(
      "UPDATE omz.meet_rooms SET deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL",
      [id],
    )) as unknown as { count: number };
  } catch (error) {
    throw OmzError.from(error);
  }
  return done.count === 1;
}

/** `store::delete` (a reserved word in TS, so also exported as `remove`). */
export { remove as delete };
