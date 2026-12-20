/**
 * A client that keeps resending an update the room refuses is held off when it opens new sockets.
 * y-websocket reconnects and re-syncs that update.
 * Only refused updates are strikes, and only strikes set or lengthen a hold.
 *
 * Times are milliseconds on the monotonic clock (`performance.now()`), Rust's `Instant`.
 */

import { OmzError } from "../../../../core/worker.ts";

/** Refused updates within [`WINDOW`] that start the first hold. */
export const STRIKES = 3;
export const WINDOW = 60_000; // ms
/** Holds grow 5, 10, 20, 40, then 60 s per strike while the level lasts. */
export const FIRST_HOLD = 5_000; // ms
export const MAX_HOLD = 60_000; // ms
/** The level falls back to none after this long without a strike. */
export const DECAY = 600_000; // ms
/** Most (identity, room) entries kept; past it the expired go, then the longest-quiet. */
export const CAP = 10_000;

/** Refused updates counted, and upgrades answered 429 because of a hold. */
let STRUCK = 0;
let HELD = 0;

// `Instant::saturating_duration_since`.
function since(now: number, then: number): number {
  return Math.max(0, now - then);
}

class Entry {
  recent: number[] = [];
  level = 0;
  last: number;
  until: number | null = null;

  constructor(now: number) {
    this.last = now;
  }

  quiet(now: number): boolean {
    return since(now, this.last) >= DECAY && (this.until === null || this.until <= now);
  }

  strike(now: number): void {
    if (this.quiet(now)) {
      this.recent = [];
      this.level = 0;
      this.until = null;
    }
    this.last = now;
    this.recent = this.recent.filter((t) => since(now, t) < WINDOW);
    this.recent.push(now);
    if (this.level > 0 || this.recent.length >= STRIKES) {
      this.level += 1;
      this.until = now + hold(this.level);
    }
  }
}

/** The hold at `level`: 5, 10, 20, 40, then 60 s (in ms). */
export function hold(level: number): number {
  return Math.min(FIRST_HOLD * 2 ** Math.min(Math.max(level - 1, 0), 4), MAX_HOLD);
}

/** Strike history per (room, person or agent); bounded by `cap` entries. */
export class Strikes {
  private readonly map = new Map<string, Entry>();
  private readonly cap: number;

  constructor(cap: number) {
    this.cap = Math.max(cap, 1);
  }

  /** Counts a refused update of `who` in `room` at `now`. */
  strike(room: string, who: string, now: number): void {
    const key = `${room}/${who}`;
    if (!this.map.has(key) && this.map.size >= this.cap) {
      this.makeRoom(now);
    }
    let entry = this.map.get(key);
    if (entry === undefined) {
      entry = new Entry(now);
      this.map.set(key, entry);
    }
    entry.strike(now);
  }

  private makeRoom(now: number): void {
    for (const [key, e] of this.map) {
      if (e.quiet(now)) this.map.delete(key);
    }
    while (this.map.size >= this.cap) {
      let oldest: string | null = null;
      let last = Infinity;
      for (const [key, e] of this.map) {
        if (e.last < last) {
          last = e.last;
          oldest = key;
        }
      }
      if (oldest === null) return;
      this.map.delete(oldest);
    }
  }

  /** How long (ms) `who` is still held off `room` at `now`, or null (reading never changes a hold). */
  held(room: string, who: string, now: number): number | null {
    const until = this.map.get(`${room}/${who}`)?.until ?? null;
    if (until === null || until <= now) return null;
    return until - now;
  }

  len(): number {
    return this.map.size;
  }

  isEmpty(): boolean {
    return this.map.size === 0;
  }
}

let TABLE: Strikes | null = null;

function table(): Strikes {
  TABLE ??= new Strikes(CAP);
  return TABLE;
}

/** Counts a refused update of `who` (person or agent) in `room`. */
export function refused(room: string, who: string): void {
  STRUCK += 1;
  table().strike(room, who, performance.now());
}

/** (refused updates, upgrades held off) since the process started. */
export function counts(): [number, number] {
  return [STRUCK, HELD];
}

/** The answer to a socket opened while held off: `429 room_update_refused`, `Retry-After` in whole seconds, at least 1. */
export function refusal(room: string, who: string): Response | null {
  const left = table().held(room, who, performance.now());
  if (left === null) return null;
  HELD += 1;
  const secs = Math.max(Math.ceil(left / 1000), 1);
  const res = OmzError.domain(
    429,
    "room_update_refused",
    `this room refused your last updates; reconnect in ${secs} s`,
    "Your copy holds content the room refuses (nested too deep or unsupported): copy your work and reload.",
  ).toResponse();
  res.headers.set("retry-after", String(secs));
  return res;
}
