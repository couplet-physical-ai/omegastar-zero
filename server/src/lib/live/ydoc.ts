/**
 * Room documents as yrs kept them, in code the blocking pool's workers load too (it imports only `yjs`).
 *
 * - [`newDoc`]: a document with a random 53-bit client id, as yrs's `Doc::new()`.
 * - [`applyUpdateLocal`]: applies an update the way yrs's `apply_update` does. Here the transaction is marked local
 *   again, and the position caches (search markers) of the types it changed are dropped.
 *
 *   Yjs's `applyUpdate` marks the transaction remote. At its end a remote transaction does two things yrs does not.
 *   (1) It gives the document a new client id when the update holds elements of the document's own id. (2)
 *   It deletes formatting marks it finds redundant in rich text, in a second transaction of its own. Yjs drops
 *   the search markers of a remote transaction too: only local index edits keep them up to date.
 * - [`Replica`]: a room's document as the updates that built it: the stored rows the room loaded, then what
 *   each transaction produced. A worker rebuilds an equal document from it, without the room encoding its state.
 * - [`chunked`]: a document's structs as a series of small updates. The room applies a large update in steps,
 *   with the event loop free between them.
 */

import * as encoding from "lib0/encoding";
import * as Y from "yjs";

// yrs ignores an empty GC block. Yjs would add one at a client's clock end to its struct store.
// That breaks Yjs's struct search, and a snapshot of the document then fails to load.
const integrateGc = Y.GC.prototype.integrate;
Y.GC.prototype.integrate = function integrate(this: Y.GC, txn: Y.Transaction, offset: number): void {
  if (this.length > 0) {
    integrateGc.call(this, txn, offset);
  }
};

/** A random integer below 2^53. */
export function randomClientId(): number {
  const words = crypto.getRandomValues(new Uint32Array(2));
  return ((words[0] ?? 0) & 0x1f_ffff) * 0x1_0000_0000 + (words[1] ?? 0);
}

/**
 * A new Yjs document with a random 53-bit client id, as yrs's `Doc::new()` (`ClientID::random`, uniform below
 * 2^53). Yjs alone picks 32 bits. The id is written into every item the server makes and into each item's origins.
 * So its width shows in the stored bytes and in the page sizes the gauge measures.
 */
export function newDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = randomClientId();
  return doc;
}

// The fields of a Yjs type and transaction this file touches (internal to Yjs, stable across 13.x).
interface Marked {
  _searchMarker: unknown[] | null;
}

/** Drops the search markers of every type `txn` changed (what a remote transaction's observers do). */
function forgetSearchMarkers(txn: Y.Transaction): void {
  for (const type of txn.changed.keys()) {
    // oxlint-disable-next-line eslint/no-underscore-dangle -- yjs internal: a type's position cache
    const markers = (type as unknown as Marked)._searchMarker;
    if (markers !== null && markers !== undefined) {
      markers.length = 0;
    }
  }
}

/**
 * Applies `update` to `doc` as yrs's `apply_update`: no client id change, no formatting cleanup (see the file
 * comment). Inside a running transaction it joins that transaction; otherwise it runs one of its own.
 */
export function applyUpdateLocal(doc: Y.Doc, update: Uint8Array): void {
  doc.transact((txn) => {
    try {
      Y.applyUpdate(doc, update);
    } finally {
      forgetSearchMarkers(txn);
      txn.local = true;
    }
  });
}

/**
 * A room's document as updates. `updates[0..grouped]` were applied in one transaction (the stored rows of the load).
 * Each later one was applied in a transaction of its own. `client` is the document's client id.
 */
export interface Replica {
  updates: Uint8Array[];
  grouped: number;
  client: number;
}

/** Bytes of a replica's updates. */
export function replicaBytes(r: Replica): number {
  let n = 0;
  for (const u of r.updates) {
    n += u.byteLength;
  }
  return n;
}

/**
 * The document `r` stands for, with the room document's client id. An update that does not apply here did not apply
 * in the room either (the room keeps only what it applied), so a failure is a bug: it throws.
 */
export function replicaDoc(r: Replica): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = r.client;
  const grouped = Math.min(r.grouped, r.updates.length);
  if (grouped > 0) {
    doc.transact(() => {
      for (let i = 0; i < grouped; i++) {
        applyUpdateLocal(doc, r.updates[i] as Uint8Array);
      }
    });
  }
  for (let i = grouped; i < r.updates.length; i++) {
    applyUpdateLocal(doc, r.updates[i] as Uint8Array);
  }
  if (doc.clientID !== r.client) {
    throw new Error("a replica changed its client id");
  }
  return doc;
}

/** About this much of a document's content goes into one update of [`chunked`] (8 plus each struct's length). */
export const CHUNK_UNITS = 64 * 1024;

/**
 * At most this many structs, or deleted ranges, go into one step of an edit that touches many places.
 * Each may split an item of the document, and a split moves the client's whole list of structs.
 * On a 4 MiB page that is about 80 microseconds each: a scattered edit held the event loop for 20 to 35 ms.
 */
export const CHUNK_STRUCTS = 64;

// The fields of a Yjs type this file reads (internal to Yjs, stable across 13.x).
interface Owned {
  _item: Y.Item | null;
}

// The item of the type that holds `s`, when that type is not a root type.
function parentItem(s: Y.Item): Y.Item | null {
  const parent = s.parent;
  if (!(parent instanceof Y.AbstractType)) {
    return null;
  }
  // oxlint-disable-next-line eslint/no-underscore-dangle -- yjs internal: the item of a nested type
  return (parent as unknown as Owned)._item;
}

/**
 * The structs of `doc` past state vector `from` (all of them when it is empty) as lib0 v1 updates of about `units`
 * each ([`CHUNK_UNITS`]), without deletions. Each update applies in full on a document at `from` that took
 * the updates before it: every struct follows its origins and its parent, as Yjs integrates them. A struct
 * whose dependency is missing throws (`doc` must hold no pending updates).
 */
export function chunked(
  doc: Y.Doc,
  from: ReadonlyMap<number, number>,
  units: number,
  most = Number.POSITIVE_INFINITY,
): Uint8Array[] {
  const store = doc.store.clients;
  const emitted = new Map<number, number>(from);
  const next = new Map<number, number>();
  for (const [client, structs] of store) {
    const at = from.get(client) ?? 0;
    const last = structs[structs.length - 1];
    const end = last === undefined ? 0 : last.id.clock + last.length;
    next.set(client, at >= end ? structs.length : at === 0 ? 0 : Y.findIndexSS(structs, at));
  }
  const done = (client: number, clock: number): boolean => clock < (emitted.get(client) ?? 0);
  // The client of the first dependency of `s` not emitted yet (null: none).
  const waitsOn = (s: Y.Item | Y.GC | undefined): number | null => {
    if (!(s instanceof Y.Item)) {
      return null;
    }
    for (const id of [s.origin, s.rightOrigin, parentItem(s)?.id ?? null]) {
      if (id !== null && !done(id.client, id.clock)) {
        return id.client;
      }
    }
    return null;
  };
  const peek = (client: number): Y.Item | Y.GC | undefined => store.get(client)?.[next.get(client) ?? 0];
  const out: Uint8Array[] = [];
  let ranges = new Map<number, [number, number]>();
  let size = 0;
  let count = 0;
  const close = (): void => {
    if (ranges.size > 0) {
      out.push(encodeRanges(store, from, ranges));
    }
    ranges = new Map();
    size = 0;
    count = 0;
  };
  for (const start of [...store.keys()].toSorted((a, b) => a - b)) {
    const stack = [start];
    while (stack.length > 0) {
      const client = stack[stack.length - 1] as number;
      const s = peek(client);
      if (s === undefined) {
        stack.pop();
        if (stack.length > 0) {
          throw new Error("a struct depends on content the document lacks");
        }
        continue;
      }
      const blocker = waitsOn(s);
      if (blocker !== null) {
        if (stack.includes(blocker)) {
          throw new Error("structs depend on each other");
        }
        stack.push(blocker);
        continue;
      }
      const i = next.get(client) ?? 0;
      const range = ranges.get(client);
      if (range === undefined) {
        ranges.set(client, [i, i]);
      } else {
        range[1] = i;
      }
      next.set(client, i + 1);
      emitted.set(client, s.id.clock + s.length);
      size += 8 + s.length;
      count += 1;
      if (stack.length > 1 && waitsOn(peek(stack[stack.length - 2] as number)) === null) {
        stack.pop();
      }
      if (size >= units || count >= most) {
        close();
      }
    }
  }
  close();
  return out;
}

// One lib0 v1 update of the structs `ranges` names (client → first and last index in its list), without deletions.
// It is written as Yjs writes the structs of an update. A first struct that starts before `from` is cut at it.
function encodeRanges(
  store: Map<number, (Y.Item | Y.GC)[]>,
  from: ReadonlyMap<number, number>,
  ranges: Map<number, [number, number]>,
): Uint8Array {
  const encoder = new Y.UpdateEncoderV1();
  encoding.writeVarUint(encoder.restEncoder, ranges.size);
  for (const [client, [first, last]] of [...ranges].toSorted((a, b) => b[0] - a[0])) {
    const structs = store.get(client) ?? [];
    const head = structs[first] as Y.Item | Y.GC;
    const offset = Math.max(0, (from.get(client) ?? 0) - head.id.clock);
    encoding.writeVarUint(encoder.restEncoder, last - first + 1);
    encoder.writeClient(client);
    encoding.writeVarUint(encoder.restEncoder, head.id.clock + offset);
    head.write(encoder, offset);
    for (let i = first + 1; i <= last; i++) {
      (structs[i] as Y.Item | Y.GC).write(encoder, 0);
    }
  }
  // An empty delete set.
  encoding.writeVarUint(encoder.restEncoder, 0);
  return encoder.toUint8Array();
}

/**
 * The delete set of `update` as lib0 v1 updates of at most `most` deleted ranges each, with no structs.
 * Applied in any order, they delete what `update` deletes. Written as Yjs writes a delete set (`writeDeleteSet`).
 */
export function deletionSteps(update: Uint8Array, most: number): Uint8Array[] {
  const ranges: [number, number, number][] = [];
  for (const [client, items] of [...Y.decodeUpdate(update).ds.clients].toSorted((a, b) => b[0] - a[0])) {
    for (const item of items) {
      ranges.push([client, item.clock, item.len]);
    }
  }
  const out: Uint8Array[] = [];
  for (let at = 0; at < ranges.length; at += most) {
    const byClient = new Map<number, [number, number][]>();
    for (const [client, clock, len] of ranges.slice(at, at + most)) {
      const list = byClient.get(client) ?? [];
      list.push([clock, len]);
      byClient.set(client, list);
    }
    const encoder = encoding.createEncoder();
    // No structs, then the delete set: clients, and for each its ranges as clock and length.
    encoding.writeVarUint(encoder, 0);
    encoding.writeVarUint(encoder, byClient.size);
    for (const [client, list] of byClient) {
      encoding.writeVarUint(encoder, client);
      encoding.writeVarUint(encoder, list.length);
      for (const [clock, len] of list) {
        encoding.writeVarUint(encoder, clock);
        encoding.writeVarUint(encoder, len);
      }
    }
    out.push(encoding.toUint8Array(encoder));
  }
  return out;
}

/** How many structs and deleted ranges `update` holds. */
export function partsOf(update: Uint8Array): number {
  const { structs, ds } = Y.decodeUpdate(update);
  let n = structs.length;
  for (const items of ds.clients.values()) {
    n += items.length;
  }
  return n;
}

/** The state vector of `doc` as `[client, clock]` pairs (yrs `ReadTxn::state_vector`). */
export function stateVectorPairs(doc: Y.Doc): [number, number][] {
  const out: [number, number][] = [];
  doc.store.clients.forEach((structs, client) => {
    const last = structs[structs.length - 1];
    if (last !== undefined) {
      out.push([client, last.id.clock + last.length]);
    }
  });
  return out;
}
