// Saved comes only from the server's count of this socket's stored messages (API.md §9 type 102): a deletion moves
// no state vector, so no vector can say a change is stored. An open socket never means "saved"; nor does an older
// server that never counts.

import * as Y from "yjs";

/** Where this window's own changes stand: none yet, not confirmed yet, confirmed, no progress for BOUND_MS while
 *  connected (resyncing once), still no progress after that resync, a server that never confirms what it stores. */
export type Saving = null | "pending" | "saved" | "behind" | "lost" | "unknown";
/** No progress this long while connected: reconnect once with a full resync. Also how long a page left with unsaved
 *  changes keeps its room. */
export const BOUND_MS = 5_000;

export type Vector = Map<number, number>;

/** Each client's end clock in an update, whatever its start (Yjs's own vector only counts runs from clock 0). */
export function endClocks(update: Uint8Array): Vector {
  const out: Vector = new Map();
  for (const s of Y.decodeUpdate(update).structs) {
    if (!(s instanceof Y.Item) && !(s instanceof Y.GC)) continue;
    const end = s.id.clock + s.length;
    if ((out.get(s.id.client) ?? 0) < end) out.set(s.id.client, end);
  }
  return out;
}

export function merge(into: Vector, sv: Vector) {
  for (const [client, clock] of sv) if ((into.get(client) ?? 0) < clock) into.set(client, clock);
}

/** `known` holds everything in `mine`. */
export const covers = (known: Vector, mine: Vector) => ![...mine].some(([client, clock]) => (known.get(client) ?? 0) < clock);

/** A step-1 vector one clock short of ours for every client the room may lack: its reply then carries the last
 *  struct of each it holds (a few bytes) and so proves how far it is, plus anything we lack. */
export function probeVector(mine: Vector, known: Vector): Vector {
  const sv: Vector = new Map(mine);
  for (const [client, clock] of mine) if ((known.get(client) ?? 0) < clock) sv.set(client, clock - 1);
  return sv;
}

export const vectorOf = (doc: Y.Doc): Vector => Y.decodeStateVector(Y.encodeStateVector(doc));
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
