/**
 * A room document's compacted size against `RoomStore.MAX_STATE_BYTES`.
 * It counts loaded bytes plus every update since, measured exactly at compactions and before refusing growth.
 * Deletions and shrinking writes pass.
 */

import * as Y from "yjs";

import { OmzError } from "../../../core/index.ts";

/** A Yjs state vector: client id to the clock after its last element (yrs `StateVector`). */
type StateVector = Map<number, number>;

/** The near-full signal goes out when the document reaches this share of its bound (percent). */
export const NEAR_FULL_PERCENT = 75;

/** 413 `docs_page_full`: the write would leave the document `bytes` long, past `limit`. */
export function pageFull(bytes: number, limit: number): OmzError {
  return OmzError.domain(
    413,
    "docs_page_full",
    `the page would be ${bytes} bytes, past its limit of ${limit} bytes`,
    "Move content to child pages or delete some: deletions are always accepted.",
  );
}

/** Bytes of rows stored since the last snapshot that compact a bounded document (half its bound). */
export function compactBytes(limit: number | null): number | null {
  return limit === null ? null : Math.floor(limit / 2);
}

/** The compacted size of the document (as a transaction on it sees it). */
export function fullSize(doc: Y.Doc): number {
  return Y.encodeStateAsUpdate(doc).length;
}

// Whether any update inserts an element `sv` lacks (an undecodable one counts as growing).
function addsElements(sv: StateVector, updates: readonly Uint8Array[]): boolean {
  return updates.some((u) => {
    let decoded: ReturnType<typeof Y.decodeUpdate>;
    try {
      decoded = Y.decodeUpdate(u);
    } catch {
      return true;
    }
    return insertsPast(decoded, sv);
  });
}

/** The end clock of every client's insertions in a decoded update (items and GC'd ranges; skips excluded). */
export function insertionEnds(decoded: ReturnType<typeof Y.decodeUpdate>): Map<number, number> {
  const ends = new Map<number, number>();
  for (const s of decoded.structs) {
    if (s instanceof Y.Skip) {
      continue;
    }
    const end = s.id.clock + s.length;
    const was = ends.get(s.id.client);
    if (was === undefined || end > was) {
      ends.set(s.id.client, end);
    }
  }
  return ends;
}

function insertsPast(u: ReturnType<typeof Y.decodeUpdate>, sv: StateVector): boolean {
  for (const [client, end] of insertionEnds(u)) {
    if (end > (sv.get(client) ?? 0)) {
      return true;
    }
  }
  return false;
}

/** The state vector of `doc` (yrs `ReadTxn::state_vector`). */
function stateVector(doc: Y.Doc): StateVector {
  const sv = new Map<number, number>();
  doc.store.clients.forEach((structs, client) => {
    const last = structs[structs.length - 1];
    if (last !== undefined) {
      sv.set(client, last.id.clock + last.length);
    }
  });
  return sv;
}

export class Gauge {
  private readonly limit: number | null;
  /** The size measured (or loaded) when `applied` was `at` */
  private base = 0;
  private at = 0;
  /** Bytes of updates applied since the room was created */
  private applied = 0;
  /** At or past the near-full mark when last looked at */
  private near = false;
  /** Crossed the near-full mark upwards: (bytes, limit) to announce */
  private signal: [number, number] | null = null;

  constructor(limit: number | null) {
    this.limit = limit;
  }

  /** `Gauge::new(limit)`. */
  static new(limit: number | null): Gauge {
    return new Gauge(limit);
  }

  /** The document was loaded from `stored` bytes (snapshot plus later rows). */
  loaded(stored: number): void {
    this.base = stored;
    this.at = this.applied;
    this.near = this.isNear();
    this.signal = null;
  }

  bytes(): number {
    return this.base + (this.applied - this.at);
  }

  /** An update of `n` bytes was applied. */
  grew(n: number): void {
    this.applied += n;
    this.look();
  }

  /** The document is exactly `exact` bytes now. */
  rebase(exact: number): void {
    this.base = exact;
    this.at = this.applied;
    this.look();
  }

  /** The near-full signal owed since the last call: (bytes, limit). */
  takeSignal(): [number, number] | null {
    const s = this.signal;
    this.signal = null;
    return s;
  }

  /** (bytes, limit) while the document is at or past the near-full mark. */
  nearNow(): [number, number] | null {
    if (this.limit === null || !this.isNear()) {
      return null;
    }
    return [this.bytes(), this.limit];
  }

  private isNear(): boolean {
    return this.limit !== null && this.bytes() * 100 >= this.limit * NEAR_FULL_PERCENT;
  }

  private look(): void {
    const near = this.isNear();
    if (near && !this.near) {
      this.signal = this.nearNow();
    }
    this.near = near;
  }

  /**
   * Before a peer's updates are applied: refused (throws 413) when they insert elements and the document plus them
   * would pass the bound (measured exactly before refusing).
   */
  admit(doc: Y.Doc, updates: readonly Uint8Array[]): void {
    const limit = this.limit;
    if (limit === null) {
      return;
    }
    const incoming = updates.reduce((n, u) => n + u.length, 0);
    if (this.bytes() + incoming <= limit || !addsElements(stateVector(doc), updates)) {
      return;
    }
    const exact = fullSize(doc);
    this.rebase(exact);
    const after = exact + incoming;
    if (after > limit) {
      throw pageFull(after, limit);
    }
  }

  /** Before a server transaction: its size, measured exactly when the estimate is past the bound. */
  beforeServer(doc: Y.Doc): number {
    if (this.limit !== null && this.bytes() > this.limit) {
      this.rebase(fullSize(doc));
    }
    return this.bytes();
  }

  /** After a server transaction produced `update`: refused (throws 413) when it grew the document past the bound. */
  admitProduced(doc: Y.Doc, update: Uint8Array, before: number): void {
    this.grew(update.length);
    const limit = this.limit;
    if (limit === null) {
      return;
    }
    if (this.bytes() <= limit || !addsElements(new Map(), [update])) {
      return;
    }
    const after = fullSize(doc);
    this.rebase(after);
    if (after > limit && after > before) {
      throw pageFull(after, limit);
    }
  }
}
