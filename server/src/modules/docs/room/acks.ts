/**
 * Count acknowledgements (`?ack=1`, y-protocol message 102): a socket's update messages are numbered in read
 * order; message k is acknowledged once everything it carried is stored. Only the socket's writer sends them.
 */

import * as encoding from "lib0/encoding";

import { Notify } from "../sync.ts";
import type { Taken } from "./index.ts";

/** y-protocol message tag of the count acknowledgement (payload: one varUint, the update messages stored). */
export const COUNT_TAG = 102;
/** y-protocol message tag of the near-full signal (payload: varUint bytes, then varUint limit). */
export const NEAR_FULL_TAG = 103;
/** The ticket of a message whose content the document does not hold yet (no store reaches it; Rust `u64::MAX`). */
const UNSETTLED = Number.POSITIVE_INFINITY;

/** `Message::Custom(tag, payload)` as yrs encodes it: the tag byte, then the payload as a varUint8Array. */
function custom(tag: number, payload: Uint8Array): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeUint8(e, tag);
  encoding.writeVarUint8Array(e, payload);
  return encoding.toUint8Array(e);
}

/** `Message::Custom(102, varUint(n))`: n=0 → `66 01 00`, n=5 → `66 01 05`, n=300 → `66 02 ac 02`. */
export function countMessage(n: number): Uint8Array {
  const payload = encoding.createEncoder();
  encoding.writeVarUint(payload, n);
  return custom(COUNT_TAG, encoding.toUint8Array(payload));
}

/** `Message::Custom(103, varUint(bytes) varUint(limit))`: the page is at `bytes` of its `limit`. */
export function nearFullMessage(bytes: number, limit: number): Uint8Array {
  const payload = encoding.createEncoder();
  encoding.writeVarUint(payload, bytes);
  encoding.writeVarUint(payload, limit);
  return custom(NEAR_FULL_TAG, encoding.toUint8Array(payload));
}

interface Book {
  /** Update messages numbered so far */
  counted: number;
  /** (last message of a batch, ticket that stores it), oldest first; tickets never decrease */
  queue: [number, number][];
  /** What unsettled messages carried that the document lacks */
  owed: Map<number, number>;
  /** A message was not applied (read-only socket): no later message is ever acknowledged */
  stopped: boolean;
}

// The document now holds what the unsettled messages carried: they are stored with `ticket`.
function settle(b: Book, ticket: number): void {
  for (const entry of b.queue) {
    if (entry[1] === UNSETTLED) {
      entry[1] = ticket;
    }
  }
  b.owed = new Map();
}

/** One `?ack=1` socket's book: the read side records, the writer sends what the stored counter covers. */
export class Acks {
  readonly #book: Book = { counted: 0, queue: [], owed: new Map(), stopped: false };
  readonly #nudge = new Notify();

  /** What earlier messages carried that the document still lacks (the room settles them once it holds it). */
  owed(): Map<number, number> {
    return new Map(this.#book.owed);
  }

  /** `n` update messages read and taken by the room as one batch; wakes the writer. */
  record(n: number, taken: Taken): void {
    const b = this.#book;
    const ticket = b.stopped ? null : taken.ticket;
    if (ticket === null || ticket === undefined) {
      b.stopped = true;
      return;
    }
    b.counted += n;
    const at = b.counted;
    const settled = taken.owed.size === 0;
    if (settled) {
      settle(b, ticket);
    } else {
      b.owed = new Map(taken.owed);
    }
    b.queue.push([at, settled ? ticket : UNSETTLED]);
    this.#nudge.notifyOne();
  }

  /** The new count once `stored` tickets are stored, when it covers more messages than the last one sent. */
  due(stored: number): number | null {
    const b = this.#book;
    let n: number | null = null;
    for (;;) {
      const front = b.queue[0];
      if (front === undefined || front[1] > stored) {
        return n;
      }
      b.queue.shift();
      n = front[0];
    }
  }

  /** The ticket that stores every message recorded so far (`null`: nothing pending, or not storable yet). */
  lastTicket(): number | null {
    const back = this.#book.queue.at(-1);
    if (back === undefined || back[1] === UNSETTLED) {
      return null;
    }
    return back[1];
  }

  /** Resolves after the next [`Acks.record`] (or at once if one happened since the last call). */
  nudged(): Promise<void> {
    return this.#nudge.notified();
  }
}
