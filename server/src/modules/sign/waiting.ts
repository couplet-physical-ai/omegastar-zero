// A short memory of each person's `sign.waiting_list` answer.
// That answer walks every sender's pending documents in the engine, so a repeat within 30 s reuses it.
// Any change to a document forgets every kept answer.
// Live updates, engine webhooks and retired accounts all count as changes.

import type { Waiting } from "./documents.ts";

/** How long an answer is kept, counted from when its read began. */
export const WAITING_TTL_MS = 30_000;

interface Kept {
  /** When the read began, in `performance.now()` time. */
  at: number;
  /** What the answer depends on besides the engine: address, public address and email. */
  key: string;
  items: Waiting[];
}

const KEPT = new Map<string, Kept>();
/** Counts the changes so far, so an answer read across a change is not kept. */
let generation = 0;

/** The change count now; pass it to `keepWaiting` when the read is done. */
export function waitingGeneration(): number {
  return generation;
}

/** The answer kept for `person` under `key`, if its read began less than 30 s before `now`. */
export function keptWaiting(person: string, key: string, now: number): Waiting[] | null {
  const kept = KEPT.get(person);
  if (kept === undefined || kept.key !== key || now - kept.at >= WAITING_TTL_MS) return null;
  return kept.items;
}

/** Keeps `items` for `person`, unless a document changed since the read began at change count `since`. */
export function keepWaiting(person: string, key: string, since: number, items: Waiting[], at: number): void {
  if (since !== generation) return;
  for (const [who, kept] of KEPT) {
    if (at - kept.at >= WAITING_TTL_MS) KEPT.delete(who);
  }
  KEPT.set(person, { at, key, items });
}

/** Each person's document counts for `sign.info`, kept and forgotten exactly like the waiting list. */
const KEPT_COUNTS = new Map<string, { at: number; key: string; counts: unknown }>();

/** The counts kept for `person` under `key`, if their read began less than 30 s before `now`. */
export function keptCounts(person: string, key: string, now: number): unknown {
  const kept = KEPT_COUNTS.get(person);
  if (kept === undefined || kept.key !== key || now - kept.at >= WAITING_TTL_MS) return null;
  return kept.counts;
}

/** Keeps `counts` for `person`, unless a document changed since the read began at change count `since`. */
export function keepCounts(person: string, key: string, since: number, counts: unknown, at: number): void {
  if (since !== generation) return;
  for (const [who, kept] of KEPT_COUNTS) {
    if (at - kept.at >= WAITING_TTL_MS) KEPT_COUNTS.delete(who);
  }
  KEPT_COUNTS.set(person, { at, key, counts });
}

/** Forgets every kept answer, after any change to a document or an account. */
export function forgetWaiting(): void {
  generation += 1;
  KEPT.clear();
  KEPT_COUNTS.clear();
}
