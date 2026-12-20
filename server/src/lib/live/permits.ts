/**
 * Bounded permits for database work rooms start on their own, such as loads and re-checks.
 * When none frees in time, the answer is `503 db_busy`.
 */

import { type AppState, OmzError } from "../../core/index.ts";
import { type Permit, Semaphore } from "./sync.ts";

/** Room loads reading stored rows at once, over every room of the process. */
export const ROOM_LOAD_PERMITS = 4;
/** The bound one room open answers within, from its own start (permit, pool, read), else `503 db_busy`. */
export const ROOM_LOAD_WAIT = 10_000; // ms

/** A named set of permits (clones share the same permits, as the Rust `Arc<Semaphore>` does). */
export class Permits {
  private readonly permitsName: string;
  private readonly cap: number;
  private readonly sem: Semaphore;

  constructor(name: string, n: number, shared?: Semaphore) {
    const capacity = Math.max(n, 1);
    this.permitsName = name;
    this.cap = capacity;
    this.sem = shared ?? new Semaphore(capacity);
  }

  /** `Permits::new(name, n)`. */
  static new(name: string, n: number): Permits {
    return new Permits(name, n);
  }

  /** Another handle on the same permits (`Clone`). */
  clone(): Permits {
    return new Permits(this.permitsName, this.cap, this.sem);
  }

  name(): string {
    return this.permitsName;
  }

  capacity(): number {
    return this.cap;
  }

  /** Permits free now. */
  available(): number {
    return this.sem.availablePermits();
  }

  /**
   * Waits at most `wait` ms for a permit (null past it, or once `signal` aborts).
   * A wait that gives up leaves the queue at once, as a dropped tokio acquire does.
   */
  async acquire(wait: number, signal?: AbortSignal): Promise<Permit | null> {
    const expires = AbortSignal.timeout(Math.max(0, Math.ceil(wait)));
    const cancel = signal === undefined ? expires : AbortSignal.any([expires, signal]);
    try {
      return await this.sem.acquire(1, cancel);
    } catch {
      return null;
    }
  }

  /** A permit only when one is free now. */
  tryAcquire(): Permit | null {
    return this.sem.tryAcquire(1);
  }
}

/** `503 db_busy`: `what` waited too long for a permit or the database. */
export function dbBusy(what: string): OmzError {
  return OmzError.domain(
    503,
    "db_busy",
    `the database is busy: ${what} waited too long for its turn`,
    "Retry after Retry-After seconds; nothing was changed.",
  );
}

// The process's room-load permits in its state.
const LOADS_KEY = Symbol("live.room_load");

/** The room-load permits every room kind of `state` shares ([`ROOM_LOAD_PERMITS`] at once, Docs and Drive alike). */
export function roomLoads(state: AppState): Permits {
  return state.extension(LOADS_KEY, () => new Permits("room_load", ROOM_LOAD_PERMITS));
}
