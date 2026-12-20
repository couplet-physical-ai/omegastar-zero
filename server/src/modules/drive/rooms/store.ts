/**
 * Live Drive files in PostgreSQL. Each room's document is one compacted state plus the updates after it
 * (`omz.drive_live_files`, `omz.drive_live_updates`), beside the seed and the file etags the room is built on.
 */

import type postgres from "postgres";

import { type Db, arr, logger, newId } from "../../../core/index.ts";
import { type Author, type Room, type RoomStore, Stored, internal } from "../../../lib/live/room.ts";
import type { LiveKind } from "./export.ts";

const log = logger("omz_drive::rooms");

/** The largest file a live room takes (its seed); bigger files preview and download only. */
export const MAX_SEED_BYTES = 50 << 20;
/** The largest compacted document a file's room may grow to (close 4413 past it). */
export const MAX_STATE_BYTES = 64 << 20;

/** What the room of a file is built on. */
export interface LiveFile {
  item_id: string;
  epoch: string;
  kind: LiveKind;
  name: string;
  seed: Uint8Array;
  seed_etag: string;
  base_etag: string;
  dirty: boolean;
  saved_at: string | null;
  saved_by: string | null;
}

/** A room's row without its seed. */
export type FileMeta = Omit<LiveFile, "seed">;

type Row = FileMeta & { seed: Buffer };

// The columns of a room's row, but its seed.
const META =
  "item_id, epoch::text AS epoch, kind, name, seed_etag, base_etag, dirty, " +
  "to_json(saved_at) #>> '{}' AS saved_at, saved_by::text AS saved_by";

function bytes(b: Uint8Array): Buffer {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
}

/** The rooms' store, and the rows beside the rooms. */
export class DriveStore implements RoomStore {
  readonly KIND = "file";
  readonly DELETED = "file deleted";
  /** The room size bound in use (tests lower it). */
  MAX_STATE_BYTES = MAX_STATE_BYTES;
  readonly TABLE_SPANS = false;
  /** Told when durable updates landed (the room keeps its own marks; nothing else to do). */
  onStored: ((id: string) => void) | null = null;

  constructor(readonly db: Db) {}

  private get sql() {
    return this.db.sql;
  }

  async load(id: string, within: number, signal?: AbortSignal): Promise<Stored> {
    return bounded(within, signal, async (track) => {
      // One statement: a compaction that commits meanwhile is seen whole or not at all.
      const rows = await track(
        this.sql.unsafe<{ head: boolean; seq: string; data: Buffer | null }[]>(
          "WITH f AS (SELECT snapshot, snapshot_seq FROM omz.drive_live_files WHERE item_id = $1) " +
            "SELECT true AS head, snapshot_seq AS seq, snapshot AS data FROM f " +
            'UNION ALL SELECT false, u.seq, u."update" FROM omz.drive_live_updates u, f ' +
            "WHERE u.item_id = $1 AND u.seq > f.snapshot_seq ORDER BY head DESC, seq",
          [id],
        ),
      );
      const [head, ...updates] = rows;
      if (head === undefined || !head.head) {
        return Stored.default();
      }
      const after = Number(head.seq);
      return {
        snapshot: head.data === null ? null : [after, new Uint8Array(head.data)],
        updates: updates.map((u) => [Number(u.seq), new Uint8Array(u.data ?? new Uint8Array())] as [number, Uint8Array]),
      };
    });
  }

  async appendBatch(id: string, rows: ReadonlyArray<readonly [Uint8Array, Author]>): Promise<number> {
    if (rows.length === 0) {
      return 0;
    }
    const out = await this.sql.unsafe<{ max: string | null }[]>(
      `WITH ins AS (INSERT INTO omz.drive_live_updates (item_id, "update", person_id, api_key_id, via_agent)
                    SELECT $1, u, p, k, a FROM unnest($2::bytea[], $3::uuid[], $4::uuid[], $5::bool[])
                         WITH ORDINALITY AS t(u, p, k, a, n) ORDER BY n
                    RETURNING seq)
       SELECT max(seq)::text AS max FROM ins`,
      [
        id,
        arr(
          rows.map((r) => bytes(r[0])),
          "bytea",
        ),
        arr(
          rows.map((r) => r[1].person),
          "uuid",
        ),
        arr(
          rows.map((r) => r[1].api_key),
          "uuid",
        ),
        arr(
          rows.map((r) => r[1].via_agent),
          "bool",
        ),
      ],
    );
    const seq = out[0]?.max ?? null;
    if (seq === null) {
      throw internal("no seq for stored updates");
    }
    return Number(seq);
  }

  async compact(id: string, upto: number, state: Uint8Array): Promise<number> {
    return this.sql.begin(async (tx) => {
      await tx.unsafe("UPDATE omz.drive_live_files SET snapshot = $2, snapshot_seq = $3, updated_at = now() WHERE item_id = $1", [
        id,
        bytes(state),
        upto,
      ]);
      const gone = await tx.unsafe("DELETE FROM omz.drive_live_updates WHERE item_id = $1 AND seq <= $2", [id, upto]);
      return gone.count;
    });
  }

  async onUpdate(room: Room<this>): Promise<void> {
    this.onStored?.(room.id);
  }

  async onRefused(id: string, author: Author, kind: string, size: number): Promise<void> {
    log.info("a live file update was refused", { item: id, person: author.person, kind, bytes: size });
  }

  /** The row of a file's room, if it has one. */
  async file(id: string): Promise<LiveFile | null> {
    const rows = await this.sql.unsafe<Row[]>(`SELECT ${META}, seed FROM omz.drive_live_files WHERE item_id = $1`, [id]);
    const row = rows[0];
    return row === undefined ? null : { ...row, seed: new Uint8Array(row.seed) };
  }

  /** The row of a file's room without its seed, if it has one. */
  async fileMeta(id: string): Promise<FileMeta | null> {
    const rows = await this.sql.unsafe<FileMeta[]>(`SELECT ${META} FROM omz.drive_live_files WHERE item_id = $1`, [id]);
    return rows[0] ?? null;
  }

  /** Builds a file's room afresh on `seed` (a new epoch): the old document and its updates go. */
  async seed(id: string, kind: LiveKind, name: string, seed: Uint8Array, etag: string): Promise<LiveFile> {
    const epoch = newId();
    await this.sql.begin(async (tx) => {
      await tx.unsafe("DELETE FROM omz.drive_live_updates WHERE item_id = $1", [id]);
      await tx.unsafe(
        "INSERT INTO omz.drive_live_files (item_id, epoch, kind, name, seed, seed_etag, base_etag) VALUES ($1, $2, $3, $4, $5, $6, $6) " +
          "ON CONFLICT (item_id) DO UPDATE SET epoch = EXCLUDED.epoch, kind = EXCLUDED.kind, name = EXCLUDED.name, " +
          "seed = EXCLUDED.seed, seed_etag = EXCLUDED.seed_etag, base_etag = EXCLUDED.base_etag, dirty = false, " +
          "snapshot = NULL, snapshot_seq = 0, saved_at = NULL, saved_by = NULL, updated_at = now()",
        [id, epoch, kind, name, bytes(seed), etag],
      );
    });
    return { item_id: id, epoch, kind, name, seed, seed_etag: etag, base_etag: etag, dirty: false, saved_at: null, saved_by: null };
  }

  /** Marks the room as holding changes the file lacks (or not). */
  async setDirty(id: string, dirty: boolean): Promise<void> {
    await this.sql.unsafe("UPDATE omz.drive_live_files SET dirty = $2, updated_at = now() WHERE item_id = $1", [id, dirty]);
  }

  /** Records a snapshot written into the file as version `etag`. */
  async saved(id: string, etag: string, by: string, dirty: boolean): Promise<string> {
    const rows = await this.sql.unsafe<{ at: string }[]>(
      "UPDATE omz.drive_live_files SET base_etag = $2, saved_by = $3, dirty = $4, saved_at = now(), updated_at = now() " +
        "WHERE item_id = $1 RETURNING to_json(saved_at) #>> '{}' AS at",
      [id, etag, by, dirty],
    );
    return rows[0]?.at ?? new Date().toISOString();
  }

  /**
   * Forgets the rooms (other than `except`, the open ones) that hold nothing unsaved and were not written for `days`
   * days. Their files have every change, and a later open builds the room again from the file. At most `limit`.
   */
  async forgetIdle(except: readonly string[], days: number, limit: number): Promise<number> {
    const gone = await this.sql.unsafe(
      "DELETE FROM omz.drive_live_files WHERE item_id IN (SELECT item_id FROM omz.drive_live_files " +
        "WHERE NOT dirty AND NOT (item_id = ANY($1::text[])) AND updated_at < now() - make_interval(days => $2) " +
        "ORDER BY updated_at LIMIT $3)",
      [arr(except, "text"), days, limit],
    );
    return gone.count;
  }

  /** Forgets a file's room (the file is gone). */
  async forget(id: string): Promise<void> {
    await this.sql.unsafe("DELETE FROM omz.drive_live_files WHERE item_id = $1", [id]);
  }
}

type Track = <T>(q: postgres.PendingQuery<T extends readonly postgres.MaybeRow[] ? T : never> | Promise<T>) => Promise<T>;

// Runs `f`, cancelling its running statement once `within` ms pass or `signal` aborts.
async function bounded<T>(within: number, signal: AbortSignal | undefined, f: (track: Track) => Promise<T>): Promise<T> {
  const running = new Set<{ cancel?: () => void }>();
  const stop = (): void => {
    for (const q of running) {
      q.cancel?.();
    }
  };
  const timer = setTimeout(stop, Math.max(1, within));
  signal?.addEventListener("abort", stop, { once: true });
  try {
    signal?.throwIfAborted();
    const track: Track = async (q) => {
      const handle = q as unknown as { cancel?: () => void };
      running.add(handle);
      try {
        return await q;
      } finally {
        running.delete(handle);
      }
    };
    return await f(track);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}
