// Saved comes only from the server's count of this socket's stored messages (API.md §9 type 102): a deletion moves
// no state vector, so no vector can say a change is stored. An open socket never means "saved"; nor does an older
// server that never counts.

import * as decoding from "lib0/decoding";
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
  try {
    return readEndClocks(update);
  } catch {
    // An update this reader does not know: Yjs reads it, and throws as it always did when it cannot.
    return decodedEndClocks(update);
  }
}

/** The same ends from Yjs's own reader, which builds every struct of the update with its content. */
function decodedEndClocks(update: Uint8Array): Vector {
  const out: Vector = new Map();
  for (const s of Y.decodeUpdate(update).structs) {
    if (!(s instanceof Y.Item) && !(s instanceof Y.GC)) continue;
    const end = s.id.clock + s.length;
    if ((out.get(s.id.client) ?? 0) < end) out.set(s.id.client, end);
  }
  return out;
}

// KEEP: Yjs has no reader of an update's lengths alone. Its readers build every struct with its content.
// That read took 150 ms for a 3.7 MB room state, on the main thread, before the same update was applied.
// The reader below follows Yjs's update format (v1, the one the room sends) and builds nothing.
// It reads only what decides a struct's length, and skips the rest by its size.

const BITS5 = 31;
const SKIP = 10;
const HAS_ORIGIN = 128;
const HAS_RIGHT_ORIGIN = 64;
const HAS_PARENT_SUB = 32;

/** Skips an item id: its client and its clock. */
function skipId(d: decoding.Decoder): void {
  decoding.readVarUint(d);
  decoding.readVarUint(d);
}

/** Skips one value written by lib0's writeAny. */
function skipAny(d: decoding.Decoder): void {
  const type = decoding.readUint8(d);
  if (type === 127 || type === 126 || type === 121 || type === 120) return;
  if (type === 125) decoding.readVarInt(d);
  else if (type === 124) d.pos += 4;
  else if (type === 123 || type === 122) d.pos += 8;
  else if (type === 119 || type === 116) decoding.readVarUint8Array(d);
  else if (type === 118) {
    for (let n = decoding.readVarUint(d); n > 0; n -= 1) {
      decoding.readVarUint8Array(d);
      skipAny(d);
    }
  } else if (type === 117) {
    for (let n = decoding.readVarUint(d); n > 0; n -= 1) skipAny(d);
  } else throw new Error("an unknown value type");
}

/** The UTF-16 length of UTF-8 text, as a decoder would give it. */
function utf16Length(bytes: Uint8Array): number {
  let length = 0;
  for (const byte of bytes) {
    if (byte < 0x80 || byte >= 0xc0) length += byte >= 0xf0 ? 2 : 1;
  }
  return length;
}

/** Reads an item's content just far enough to know its length, as Yjs's content classes count it. */
function contentLength(d: decoding.Decoder, ref: number): number {
  switch (ref) {
    // Deleted content: its length.
    case 1:
      return decoding.readVarUint(d);
    // JSON and any values: one per value.
    case 2:
    case 8: {
      const n = decoding.readVarUint(d);
      for (let i = 0; i < n; i += 1) {
        if (ref === 2) decoding.readVarUint8Array(d);
        else skipAny(d);
      }
      return n;
    }
    // A string counts its UTF-16 units: one per UTF-8 lead byte, two for a four-byte one.
    case 4:
      return utf16Length(decoding.readVarUint8Array(d));
    // Binary and embed: one buffer or JSON text.
    case 3:
    case 5:
      decoding.readVarUint8Array(d);
      return 1;
    // A format: its key and its JSON value.
    case 6:
      decoding.readVarUint8Array(d);
      decoding.readVarUint8Array(d);
      return 1;
    // A type: an XML element and an XML hook carry a name.
    case 7: {
      const type = decoding.readVarUint(d);
      if (type > 6) throw new Error("an unknown type");
      if (type === 3 || type === 5) decoding.readVarUint8Array(d);
      return 1;
    }
    // A subdocument: its guid and its options.
    case 9:
      decoding.readVarUint8Array(d);
      skipAny(d);
      return 1;
    default:
      throw new Error("an unknown content");
  }
}

/** Each client's end clock in a v1 update: the end of its last item or gc struct; skips leave no end. */
function readEndClocks(update: Uint8Array): Vector {
  const d = decoding.createDecoder(update);
  const out: Vector = new Map();
  for (let clients = decoding.readVarUint(d); clients > 0; clients -= 1) {
    const structs = decoding.readVarUint(d);
    const client = decoding.readVarUint(d);
    let clock = decoding.readVarUint(d);
    let end = 0;
    for (let i = 0; i < structs; i += 1) {
      const info = decoding.readUint8(d);
      if (info === SKIP) {
        clock += decoding.readVarUint(d);
        continue;
      }
      const ref = info & BITS5;
      if (ref === 0) clock += decoding.readVarUint(d);
      else {
        if (info & HAS_ORIGIN) skipId(d);
        if (info & HAS_RIGHT_ORIGIN) skipId(d);
        if ((info & (HAS_ORIGIN | HAS_RIGHT_ORIGIN)) === 0) {
          // The parent: a root type's name, or the id of the item that holds it.
          if (decoding.readVarUint(d) === 1) decoding.readVarUint8Array(d);
          else skipId(d);
          if (info & HAS_PARENT_SUB) decoding.readVarUint8Array(d);
        }
        clock += contentLength(d, ref);
      }
      end = clock;
    }
    if ((out.get(client) ?? 0) < end) out.set(client, end);
  }
  if (d.pos > d.arr.length) throw new Error("the update ended early");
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
