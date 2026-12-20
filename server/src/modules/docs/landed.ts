/**
 * After a content write is in the room (applied, maybe stored): the derive refresh and the audit row. Neither may
 * turn a landed write into a retryable answer; an audit row is written only once its write is stored.
 */

import { type AppState, F64, logger } from "../../core/index.ts";

import type { Caller } from "./caller.ts";
import * as content from "./content.ts";
import * as db from "./db/index.ts";
import * as derive from "./derive.ts";
import { DERIVE_WAIT_REST } from "./derive.ts";
import * as health from "./health.ts";
import type { Counters } from "./health.ts";
import { type Author, type Written, dbBusy } from "./room/index.ts";
import { type DocRoom, outsideRefreshLock } from "./room/store.ts";
import { timeout } from "./sync.ts";

const log = logger("omz_docs::landed");

/** Writes that landed without their audit row since the process started (each also logged at error). */
export let UNAUDITED_WRITES = 0;
/** Writes answered 202 whose derive and audit still wait for the store. */
export let PENDING_COMPLETIONS = 0;
/** A completion still waiting this long logs one warning, then keeps waiting. */
export const COMPLETION_WARN = 120_000; // ms
/** A page with this many completions waiting refuses new server-side content writes (503 `db_busy`). */
export const MAX_PENDING_COMPLETIONS = 32;

/** Completions waiting per page, over the process. */
const WAITING = new Map<string, number>();

export function waiting(): Map<string, number> {
  return WAITING;
}

/** `503 db_busy` when `page` already has [`MAX_PENDING_COMPLETIONS`] writes waiting for their store. */
export function admit(page: string): void {
  if ((waiting().get(page) ?? 0) >= MAX_PENDING_COMPLETIONS) {
    throw dbBusy("storing this page's earlier writes");
  }
}

/**
 * The `content_rev` after a landed write.
 * `null` while it is not stored; a completion derives it once stored.
 * Also `null` when its derive missed [`DERIVE_WAIT_REST`]; the task, the next edit or the sweep derives it.
 * `signal` (the request's) ends the wait when the caller is gone (rejecting with its reason), as a dropped Rust
 * future; the derive goes on.
 */
export async function derived(
  st: AppState,
  room: DocRoom,
  author: Author,
  w: Written,
  signal?: AbortSignal,
): Promise<number | null> {
  if (!w.stored) {
    if (w.ticket !== null) {
      spawnCompletion(room, author, w.ticket);
    }
    return null;
  }
  try {
    const rev = await derive.refreshWithin(room, author, DERIVE_WAIT_REST, signal);
    return rev !== null ? rev : await content.storedRev(st, room.id);
  } catch (e) {
    if (signal?.aborted === true) {
      throw e;
    }
    const seq = room.durableSeq();
    log.warn("no derived rev after a stored write; it is derived later", { page: room.id, seq, error: shown(e) });
    return null;
  }
}

/** One completion waiting for its store: counted per page and in the health gauge until `release()`. */
export class Pending {
  private done = false;

  constructor(
    readonly page: string,
    readonly counters: Counters | null,
  ) {
    waiting().set(page, (waiting().get(page) ?? 0) + 1);
    PENDING_COMPLETIONS += 1;
    if (counters !== null) {
      counters.pending_completions += 1;
    }
  }

  /** Rust's `Drop`: idempotent. */
  release(): void {
    if (this.done) {
      return;
    }
    this.done = true;
    const w = waiting();
    const n = w.get(this.page);
    if (n !== undefined) {
      const left = Math.max(0, n - 1);
      if (left === 0) {
        w.delete(this.page);
      } else {
        w.set(this.page, left);
      }
    }
    PENDING_COMPLETIONS -= 1;
    if (this.counters !== null) {
      this.counters.pending_completions -= 1;
    }
  }
}

const COMPLETIONS = Symbol("docs.completions");

// The completions of `st` still running.
function completions(st: AppState): Set<Promise<void>> {
  return st.extension(COMPLETIONS, () => new Set<Promise<void>>());
}

/** Waits at most `within` ms for the completions of `st` still running (before its pool closes). */
export async function drainCompletions(st: AppState, within: number): Promise<void> {
  const running = [...completions(st)];
  if (running.length > 0) {
    await timeout(within, Promise.allSettled(running));
  }
}

// A 202 write: waits (no time limit, one warning past COMPLETION_WARN) until the room stores it, then derives.
function spawnCompletion(room: DocRoom, author: Author, ticket: number): void {
  const st = room.store().state();
  const counters = st === null ? null : health.counters(st);
  const pending = new Pending(room.id, counters);
  outsideRefreshLock(() => {
    const task = (async () => {
      try {
        const settled = room.settled(ticket);
        const first = await timeout(COMPLETION_WARN, settled);
        let outcome;
        if (first.ok) {
          outcome = first.value;
        } else {
          log.warn("a write still waits for its store", { page: room.id, ticket });
          outcome = await settled;
        }
        if (outcome === "Stored") {
          try {
            await derive.refresh(room, author);
          } catch (e) {
            log.debug("completion derive failed; the sweep derives it", { page: room.id, error: shown(e) });
          }
        } else {
          log.warn("write dropped before it was stored", { page: room.id, ticket });
        }
      } finally {
        pending.release();
      }
    })();
    if (st !== null) {
      const running = completions(st);
      running.add(task);
      void task.finally(() => running.delete(task));
    }
  });
}

/** Writes the audit row of a stored write; a failure is counted and logged (the change is in the page). */
export async function audit(st: AppState, c: Caller, page: string, action: string, counts: unknown): Promise<void> {
  // `Value::Object(m) => m`, any other value (a number, `F64` included) => `{"counts": value}`.
  const data: Record<string, unknown> = isObject(counts) ? { ...counts } : { counts };
  try {
    await db.begin(st, async (tx) => {
      await db.audit(tx, c, action, `page:${page}`, data);
    });
  } catch (e) {
    UNAUDITED_WRITES += 1;
    health.counters(st).unaudited_writes += 1;
    log.error("docs write landed without its audit row", { page, action, error: shown(e) });
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof F64) && !JSON.isRawJSON(v);
}

function shown(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
