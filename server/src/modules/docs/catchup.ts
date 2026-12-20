/**
 * Derived content that fell behind its stored updates is caught up.
 * That happens after a crash between a store and its derive, or a derive that timed out.
 * At boot, a sweep covers every page with updates past its `derived_seq`.
 * At stop, a bounded drain covers every loaded room.
 */

import { type AppState, NIL_UUID, OmzError, type Sql, arr, logger } from "../../core/index.ts";
import { refreshSwept } from "./derive.ts";
import { rooms as liveRooms } from "./live.ts";
import type { DocRoom } from "./room/store.ts";

const log = logger("omz_docs::catchup");

/** Pages read per sweep pass. */
export const SWEEP_BATCH = 100;
/** Derives a sweep or drain runs at once. */
export const AT_ONCE = 2;
/** How long the drain at stop may take. */
export const DRAIN_WAIT = 3_000; // ms

/** What a catch-up did. */
export interface Caught {
  derived: number;
  unchanged: number;
  failed: number;
  /** Pages left for later (the drain ran out of time) */
  skipped: number;
}

/** `Caught::default()` and its methods. */
export const Caught = {
  default(): Caught {
    return { derived: 0, unchanged: 0, failed: 0, skipped: 0 };
  },
  add(c: Caught, o: Outcome): void {
    switch (o) {
      case "Derived":
        c.derived += 1;
        break;
      case "Unchanged":
        c.unchanged += 1;
        break;
      case "Failed":
        c.failed += 1;
        break;
    }
  },
} as const;

type Outcome = "Derived" | "Unchanged" | "Failed";

/**
 * Runs at most `n` items at once. Calls `each` as tasks finish and starts the next item when a run ends.
 * An abort starts no further items and sends no more results to `each`. The promise rejects with the abort reason.
 * The signal also lets `f` end its own waits.
 */
async function bufferUnordered<T, R>(
  items: Iterable<T>,
  n: number,
  f: (item: T, signal?: AbortSignal) => Promise<R>,
  each: (r: R) => void,
  signal?: AbortSignal,
): Promise<void> {
  const it = items[Symbol.iterator]();
  let exhausted = false;
  const lane = async (): Promise<void> => {
    for (;;) {
      signal?.throwIfAborted();
      if (exhausted) return;
      const next = it.next();
      if (next.done === true) {
        exhausted = true;
        return;
      }
      const r = await f(next.value, signal);
      signal?.throwIfAborted();
      each(r);
    }
  };
  await Promise.all(Array.from({ length: n }, lane));
}

function* map<T, R>(items: Iterable<T>, f: (item: T) => R): Generator<R> {
  for (const item of items) yield f(item);
}

/**
 * Derives pages with stored updates beyond their `derived_seq`, in id order.
 * An abort cancels the active statement and starts no further page. Spawned derives continue running.
 * The promise rejects with the abort reason.
 */
export async function sweep(st: AppState, signal?: AbortSignal): Promise<Caught> {
  signal?.throwIfAborted();
  const rooms = liveRooms(st);
  const db = st.db().sql;
  const caught = Caught.default();
  let after = NIL_UUID;
  for (;;) {
    const ids = await stalePages(db, after, SWEEP_BATCH, signal);
    const last = ids[ids.length - 1];
    if (last === undefined) {
      return caught;
    }
    after = last;
    const pages = map(ids, (id) => rooms.get(id));
    await bufferUnordered(pages, AT_ONCE, swept, (o) => Caught.add(caught, o), signal);
  }
}

/** At stop: every loaded room whose derived content is behind is derived, within `wait` ms in all. */
export async function drain(st: AppState, wait: number): Promise<Caught> {
  let rooms: ReturnType<typeof liveRooms>;
  let db: Sql;
  try {
    rooms = liveRooms(st);
  } catch {
    return Caught.default();
  }
  try {
    db = st.db().sql;
  } catch {
    return Caught.default();
  }
  const loaded: string[] = rooms.all().map((r: DocRoom) => r.id);
  let stale: string[];
  try {
    stale = await staleAmong(db, loaded);
  } catch (e) {
    log.warn("finding stale pages at stop failed; the boot sweep derives them", {
      error: OmzError.from(e).message,
    });
    return { ...Caught.default(), skipped: loaded.length };
  }
  let left = stale.length;
  const caught = Caught.default();
  const pages = map(stale, (id) => rooms.get(id));
  // Past `wait` the stream is dropped (`time::timeout`): nothing new starts, nothing more is counted, and the waits
  // for derives in flight end. Each derive goes on in its own task, as `refresh_swept`'s spawned task does in Rust.
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DOMException("deadline has elapsed", "TimeoutError")),
    Math.max(0, wait),
  );
  let ran = true;
  try {
    await bufferUnordered(
      pages,
      AT_ONCE,
      swept,
      (o) => {
        Caught.add(caught, o);
        left -= 1;
      },
      deadline.signal,
    );
  } catch (e) {
    if (!deadline.signal.aborted) throw e;
    ran = false;
  } finally {
    clearTimeout(timer);
  }
  caught.skipped = left;
  if (!ran) {
    log.warn("derives left at stop; the boot sweep derives them", { left: caught.skipped });
  }
  return caught;
}

// A dropped catch-up (`signal`) rethrows: in Rust its future was gone, so nothing is logged or counted.
async function swept(room: DocRoom, signal?: AbortSignal): Promise<Outcome> {
  try {
    const rev = await refreshSwept(room, signal);
    return rev === null ? "Unchanged" : "Derived";
  } catch (e) {
    if (signal?.aborted === true) throw e;
    log.debug("catch-up derive failed", { page: room.id, error: OmzError.from(e).message });
    return "Failed";
  }
}

type Pending<T> = Promise<T> & { cancel(): unknown };

// A statement a dropped future cancels: `signal` aborting sends it a cancel request and rejects with its reason.
async function cancelled<T>(query: Pending<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return query;
  signal.throwIfAborted();
  const onAbort = (): void => {
    query.cancel();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await query;
  } catch (e) {
    if (signal.aborted) throw signal.reason;
    throw e;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Pages after `after` (id order) with a stored update past their `derived_seq`.
 * `signal` cancels the statement (a dropped sweep).
 */
export async function stalePages(db: Sql, after: string, limit: number, signal?: AbortSignal): Promise<string[]> {
  const rows = await cancelled(
    db.unsafe<{ id: string }[]>(
      `SELECT p.id FROM omz.docs_pages p
         WHERE p.id > $1 AND p.deleted_at IS NULL
           AND (EXISTS (SELECT 1 FROM omz.docs_page_updates u WHERE u.page_id = p.id AND u.seq > p.derived_seq)
                OR EXISTS (SELECT 1 FROM omz.docs_page_state s WHERE s.page_id = p.id AND s.seq > p.derived_seq))
         ORDER BY p.id LIMIT $2`,
      [after, limit],
    ),
    signal,
  );
  return rows.map((r) => r.id);
}

async function staleAmong(db: Sql, ids: string[]): Promise<string[]> {
  if (ids.length === 0) {
    return [];
  }
  const rows = await db.unsafe<{ id: string }[]>(
    `SELECT p.id FROM omz.docs_pages p
         WHERE p.id = ANY($1) AND p.deleted_at IS NULL
           AND (EXISTS (SELECT 1 FROM omz.docs_page_updates u WHERE u.page_id = p.id AND u.seq > p.derived_seq)
                OR EXISTS (SELECT 1 FROM omz.docs_page_state s WHERE s.page_id = p.id AND s.seq > p.derived_seq))
         ORDER BY p.id`,
    [arr(ids, "uuid")],
  );
  return rows.map((r) => r.id);
}
