/**
 * The lib0-v1 update format exactly as yrs 0.28's `Update::decode` reads it, read with loops instead of recursion.
 * A hostile update is measured before the engine sees it. The engine's value decoding and deletes recurse.
 *
 * The reader below is yrs's `DecoderV1` over a `Cursor`, byte for byte.
 * That covers its var ints with wrapping shifts of at most 11 bytes, strict UTF-8 strings, big-endian floats
 * and bigints.
 * lib0's own JS decoder has 53-bit limits and does not wrap, so it is not used here.
 *
 * This server applies updates with Yjs, not yrs. Each place where Yjs reads the same bytes differently is marked
 * DIVERGENCE below. There the scanner's measure would not hold for what Yjs integrates.
 * So such an update is refused as malformed too, after every refusal of yrs's own (see [`Read`]).
 * No Yjs or yrs writer produces one: legacy JSON content, XML hooks, var ints past their width, an unused info bit,
 * empty items.
 */

import { MAX_VALUE_DEPTH, type Refusal } from "../depth.ts";

/** `(client, clock)` of one element. */
export type Id = [client: number, clock: number];

/** Yjs client ids are 53-bit numbers; yrs silently drops higher bits, so they are refused. */
const CLIENT_LIMIT = 2 ** 53;

// yrs::block and yrs::types constants.
const BLOCK_GC_REF_NUMBER = 0;
const BLOCK_SKIP_REF_NUMBER = 10;
const HAS_ORIGIN = 0b1000_0000;
const HAS_RIGHT_ORIGIN = 0b0100_0000;
const HAS_PARENT_SUB = 0b0010_0000;
/** Neither a flag nor part of yrs's content kind (`info & 0b1111`), but part of Yjs's (`info & 0b1_1111`). */
const UNUSED_INFO_BIT = 0b0001_0000;
const TYPE_REFS_ARRAY = 0;
const TYPE_REFS_MAP = 1;
const TYPE_REFS_TEXT = 2;
const TYPE_REFS_XML_ELEMENT = 3;
const TYPE_REFS_XML_FRAGMENT = 4;
const TYPE_REFS_XML_HOOK = 5;
const TYPE_REFS_XML_TEXT = 6;

export type Parent =
  /** A root type, by name */
  | { kind: "Root" }
  /** The shared type that item `id` holds */
  | { kind: "Of"; id: Id }
  /** The parent of the item's origin (or right origin) */
  | { kind: "Inherited" };

const ROOT: Parent = { kind: "Root" };
const INHERITED: Parent = { kind: "Inherited" };

export type Kind =
  | { kind: "Gc" }
  | { kind: "Skip" }
  | {
      kind: "Item";
      is_type: boolean;
      origin: Id | null;
      right: Id | null;
      parent: Parent;
      key: SpanKey | null;
      value: SpanValue;
    };

const GC: Kind = { kind: "Gc" };
const SKIP: Kind = { kind: "Skip" };

/** A table cell attribute whose value docs rooms bound (`colspan`, `rowspan`), when an item names it as its key. */
export type SpanKey = "Col" | "Row";

export const SpanKey = {
  Col: "Col" as SpanKey,
  Row: "Row" as SpanKey,

  of(key: string): SpanKey | null {
    switch (key) {
      case "colspan":
        return "Col";
      case "rowspan":
        return "Row";
      default:
        return null;
    }
  },

  /** The largest span the editor and docs-model accept (they share these numbers). */
  max(key: SpanKey): number {
    return key === "Col" ? 1000 : 65534;
  },

  name(key: SpanKey): string {
    return key === "Col" ? "colspan" : "rowspan";
  },
};

/** An item's content read as a span value: whole numbers from `lo` to `hi`, deleted content, or anything else. */
export type SpanValue = { kind: "Whole"; lo: number; hi: number } | { kind: "Gone" } | { kind: "Other" };

const GONE: SpanValue = { kind: "Gone" };
const OTHER: SpanValue = { kind: "Other" };

export const SpanValue = {
  Gone: GONE,
  Other: OTHER,

  whole(lo: number, hi: number): SpanValue {
    return { kind: "Whole", lo, hi };
  },

  and(self: SpanValue, next: SpanValue): SpanValue {
    if (self.kind === "Whole" && next.kind === "Whole") {
      return { kind: "Whole", lo: Math.min(self.lo, next.lo), hi: Math.max(self.hi, next.hi) };
    }
    if (self.kind === "Gone") return next;
    if (next.kind === "Gone") return self;
    return OTHER;
  },
};

/** One struct of an update: `len` clocks of `client` from `clock`. */
export interface Struct {
  client: number;
  clock: number;
  len: number;
  kind: Kind;
}

export function structEnd(s: Struct): number {
  return s.clock + s.len;
}

/**
 * A refusal on its way out of the scanner (Rust's `?`): thrown inside, caught and returned at the public API.
 * Not an `Error`, so a refused update costs no stack trace.
 */
export class Refused {
  constructor(readonly refusal: Refusal) {}
}

export function refuse(refusal: Refusal): never {
  throw new Refused(refusal);
}

export function malformed(what: string): never {
  return refuse({ kind: "Malformed", what });
}

/** Any decode error: `bad` in Rust. */
function bad(): never {
  return malformed("unreadable update");
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const U64_MASK = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const I64_BOUND = 1n << 63n;

/**
 * The update's decoder, yrs's `DecoderV1` over a `Cursor`.
 * It also holds whether a JS bigint value, lib0's `Any` tag 122, is refused.
 * yrs reads it as the same integer, so the docs model could not tell. New updates to docs rooms refuse it
 * anywhere in a value.
 */
class D {
  next = 0;
  /** The first place where Yjs would read these bytes differently from yrs (see [`Read`]) */
  divergence: string | null = null;
  readonly empty_gcs: EmptyGc[] = [];
  private view: DataView | null = null;

  constructor(
    readonly buf: Uint8Array,
    readonly no_bigint: boolean,
  ) {}

  diverge(what: string): void {
    this.divergence ??= what;
  }

  readU8(): number {
    const b = this.buf[this.next];
    if (b === undefined) bad();
    this.next += 1;
    return b;
  }

  readExact(len: number): Uint8Array {
    if (this.next + len > this.buf.length) bad();
    const slice = this.buf.subarray(this.next, this.next + len);
    this.next += len;
    return slice;
  }

  /** `read_var::<u32>`: shifts wrap at 32 bits, at most 11 bytes. */
  readVarU32(): number {
    let num = 0;
    let len = 0;
    for (;;) {
      const r = this.readU8();
      const p = r & 0x7f;
      // DIVERGENCE (Yjs): lib0's `readVarUint` reads the exact value where yrs wraps it at 32 bits.
      // So the engine would read a value of 2^32 or more as another number. Its payload has bits at 32 and up.
      if (len >= 28 && (len > 28 ? p !== 0 : p >= 16)) this.diverge("a number that does not fit 32 bits");
      // JS shifts take the count mod 32, as `u32::wrapping_shl`; bits shifted out are dropped.
      num = (num | (p << len)) >>> 0;
      len += 7;
      if (r < 0x80) return num;
      if (len > 70) bad();
    }
  }

  /**
   * `read_var::<u64>` (also `usize`): shifts wrap at 64 bits, at most 11 bytes. Exact below 2^53; a larger value
   * comes back rounded, never below 2^53 (enough for the client limit and for counts the buffer cannot hold).
   */
  readVarU64(wrapped: string): number {
    let num = 0;
    let len = 0;
    const start = this.next;
    for (;;) {
      const r = this.readU8();
      if (len >= 49) return this.readVarU64Big(start, wrapped);
      num += (r & 0x7f) * 2 ** len;
      len += 7;
      if (r < 0x80) return num;
    }
  }

  // The same var int from `start`, read again with 64-bit wrapping arithmetic.
  private readVarU64Big(start: number, wrapped: string): number {
    this.next = start;
    let num = 0n;
    let len = 0;
    for (;;) {
      const r = this.readU8();
      const p = r & 0x7f;
      // DIVERGENCE (Yjs): lib0 reads the exact value where yrs wraps it at 64 bits (payload bits at 64 and up).
      if (len >= 63 && (len > 63 ? p !== 0 : p >= 2)) this.diverge(wrapped);
      num |= BigInt(p) << BigInt(len % 64);
      len += 7;
      if (r < 0x80) return Number(num & U64_MASK);
      if (len > 70) bad();
    }
  }

  /**
   * `read_var::<i64>`: a sign bit and 6 bits, then 7 per byte. yrs is built with overflow checks, so a shift past
   * 63 bits (an 11th byte) or negating `i64::MIN` panics there; here they are refused as unreadable.
   */
  readVarI64(): number {
    let r = this.readU8();
    const negative = (r & 0x40) !== 0;
    if ((r & 0x80) === 0) {
      const small = r & 0x3f;
      return negative ? -small : small;
    }
    let num = BigInt(r & 0x3f);
    let len = 6;
    for (;;) {
      r = this.readU8();
      if (len >= 64) bad();
      num |= BigInt(r & 0x7f) << BigInt(len);
      len += 7;
      if (r < 0x80) {
        // DIVERGENCE (Yjs): lib0's `readVarInt` keeps the exact magnitude where yrs drops the bits past 63.
        // yrs also reads bit 63 as the sign. So a magnitude of 2^63 or more would be another number to the engine.
        // A table span the index judged in range could be out of range there.
        if (num >= I64_BOUND) this.diverge("an integer that does not fit 64 bits");
        const value = BigInt.asIntN(64, num);
        if (!negative) return Number(value);
        if (value === I64_MIN) bad();
        return Number(-value);
      }
      if (len > 70) bad();
    }
  }

  private dataView(): DataView {
    this.view ??= new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    return this.view;
  }

  readF32(): number {
    const at = this.next;
    this.readExact(4);
    return this.dataView().getFloat32(at, false);
  }

  readF64(): number {
    const at = this.next;
    this.readExact(8);
    return this.dataView().getFloat64(at, false);
  }

  readI64(): number {
    const at = this.next;
    this.readExact(8);
    return Number(this.dataView().getBigInt64(at, false));
  }

  readBuf(): Uint8Array {
    return this.readExact(this.readVarU32());
  }

  /** Wire bytes must be valid UTF-8 (a BOM is kept, as Rust's `str::from_utf8` keeps it). */
  readString(): string {
    const bytes = this.readBuf();
    try {
      return UTF8.decode(bytes);
    } catch {
      return bad();
    }
  }

  readInfo(): number {
    return this.readU8();
  }

  readParentInfo(): boolean {
    return this.readVarU32() === 1;
  }

  readTypeRef(): number {
    return this.readU8();
  }

  readLen(): number {
    return this.readVarU32();
  }

  readKey(): string {
    return this.readString();
  }

  readDsClock(): number {
    return this.readVarU32();
  }

  readDsLen(): number {
    return this.readVarU32();
  }

  remaining(): number {
    return this.buf.length - this.next;
  }
}

/**
 * An update as yrs reads it, and the first place where Yjs would read the same bytes differently.
 * Yjs is the engine this server applies updates with.
 * yrs's own refusals come first and are thrown. A divergence is only reported.
 * The caller refuses it as malformed once nothing yrs refuses is left, keeping yrs's reason for all yrs refuses.
 * After a divergence the two readers see different structures.
 * So the depth measured here would not bound what the engine integrates.
 */
export interface Read {
  structs: Struct[];
  divergence: string | null;
  /** Empty GC blocks (never in `structs`): Yjs leaves one pending when it starts past the client's clocks */
  empty_gcs: EmptyGc[];
}

/** An empty GC block at `clock` of `client`; `after` = the end of the client's last struct before it in the update. */
export interface EmptyGc {
  client: number;
  clock: number;
  after: number | null;
}

/**
 * Every struct of a whole lib0-v1 update; anything yrs could not read, or would read past, is refused.
 * With `no_bigint`, a bigint value anywhere is refused too. Throws [`Refused`].
 */
export function read(bytes: Uint8Array, no_bigint: boolean): Read {
  const d = new D(bytes, no_bigint);
  const clients = d.readVarU32();
  const out: Struct[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < clients; i++) {
    readClient(d, out, seen);
  }
  readDeleteSet(d);
  if (d.remaining() === 0) return { structs: out, divergence: d.divergence, empty_gcs: d.empty_gcs };
  return malformed("trailing bytes after the update");
}

function readClient(d: D, out: Struct[], seen: Set<number>): void {
  const blocks = d.readVarU32();
  const client = clientId(d);
  const clock = d.readVarU32();
  if (seen.has(client)) malformed("a client listed twice");
  seen.add(client);
  if (readBlocks(d, out, client, clock, blocks) === 0) {
    malformed("a client listed without a block");
  }
}

// yrs keeps a client's list even when it reads no block into it, or only empty items.
// It then unwraps that list's first block when trimming what the document has, so such a client is refused.
// Returns the blocks yrs keeps.
function readBlocks(d: D, out: Struct[], client: number, from: number, blocks: number): number {
  let clock = from;
  let kept = 0;
  let after: number | null = null;
  for (let b = 0; b < blocks; b++) {
    const block = readStruct(d);
    if (block === null) continue;
    const [len, kind] = block;
    kept += 1;
    if (len > 0) out.push({ client, clock, len, kind });
    if (len > 0 && kind.kind !== "Skip") after = clock + len;
    if (len === 0 && kind.kind === "Gc") d.empty_gcs.push({ client, clock, after });
    clock += len;
    if (clock > 0xffff_ffff) malformed("clock overflow");
  }
  return kept;
}

function clientId(d: D): number {
  // A client id past 64 bits wraps in yrs (perhaps under 2^53); lib0 reads it whole: a divergence.
  const client = d.readVarU64("client id over 53 bits");
  if (client < CLIENT_LIMIT) return client;
  return malformed("client id over 53 bits");
}

function readId(d: D): Id {
  const client = clientId(d);
  return [client, d.readVarU32()];
}

// Empty items are dropped by yrs; empty GC and skip blocks change nothing, so the caller drops them too.
function readStruct(d: D): [number, Kind] | null {
  const info = d.readInfo();
  switch (info) {
    case BLOCK_SKIP_REF_NUMBER:
      return [d.readVarU32(), SKIP];
    case BLOCK_GC_REF_NUMBER:
      return [d.readLen(), GC];
    default: {
      // DIVERGENCE (Yjs): yrs takes the content kind from the low 4 bits, and Yjs from the low 5 (`info & BITS5`).
      // Yjs has no reader for a kind of 16 or more. No writer sets that bit.
      if ((info & UNUSED_INFO_BIT) !== 0) d.diverge("an item with an unknown flag");
      const [len, kind] = readItem(d, info);
      if (len > 0) return [len, kind];
      // DIVERGENCE (Yjs): yrs drops an empty item; Yjs integrates it as a zero-length struct that shares its clock
      // with the next one. No writer produces one.
      d.diverge("an empty item");
      return null;
    }
  }
}

function readItem(d: D, info: number): [number, Kind] {
  const origin = (info & HAS_ORIGIN) !== 0 ? readId(d) : null;
  const right = (info & HAS_RIGHT_ORIGIN) !== 0 ? readId(d) : null;
  const [parent, key] = origin === null && right === null ? readParent(d, info) : [INHERITED, null];
  const [len, is_type, value] = readContent(d, info & 0b1111);
  return [len, { kind: "Item", is_type, origin, right, parent, key, value }];
}

function readParent(d: D, info: number): [Parent, SpanKey | null] {
  let parent: Parent;
  if (d.readParentInfo()) {
    d.readString();
    parent = ROOT;
  } else {
    parent = { kind: "Of", id: readId(d) };
  }
  const key = (info & HAS_PARENT_SUB) !== 0 ? SpanKey.of(d.readString()) : null;
  return [parent, key];
}

// (clock length, is a shared type, as a span value) of one item's content, per yrs's `ItemContent::decode`.
function readContent(d: D, content: number): [number, boolean, SpanValue] {
  switch (content) {
    case 1:
      return [d.readLen(), false, GONE];
    case 2:
      return [jsonStrings(d), false, OTHER];
    case 4:
      return [utf16Len(d.readString()), false, OTHER];
    case 7:
      readType(d);
      return [1, true, OTHER];
    case 8:
      return anyValues(d);
    case 9:
      return refuse({ kind: "Unsupported", what: "subdocuments" });
    default:
      oneValue(d, content);
      return [1, false, OTHER];
  }
}

// Binary, embed and format content: one clock each.
function oneValue(d: D, content: number): void {
  switch (content) {
    case 3:
      d.readBuf();
      return;
    case 5:
      jsonValue(d);
      return;
    case 6:
      d.readKey();
      jsonValue(d);
      return;
    default:
      malformed("unknown content");
  }
}

// An embed or format value (JSON text): nested too deep is a depth refusal, like any other value.
function jsonValue(d: D): void {
  const text = d.readString();
  const depth = jsonDepth(text);
  if (depth >= MAX_VALUE_DEPTH) {
    refuse({ kind: "TooDeep", depth });
  }
  if (!serdeJsonAny(text)) bad();
}

// Brackets open at once outside strings; serde_json, which yrs parses these with, stops at 128.
export function jsonDepth(text: string): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  let escaped = false;
  // Every byte of the UTF-8 text that matters is ASCII, so UTF-16 units read the same.
  for (let i = 0; i < text.length; i++) {
    const b = text.charCodeAt(i);
    if (inString) {
      // `string_byte`: (still inside, the next byte is escaped).
      if (escaped) escaped = false;
      else if (b === 0x5c) escaped = true;
      else if (b === 0x22) inString = false;
      continue;
    }
    switch (b) {
      case 0x5b: // [
      case 0x7b: // {
        depth += 1;
        max = Math.max(max, depth);
        break;
      case 0x5d: // ]
      case 0x7d: // }
        depth = Math.max(0, depth - 1);
        break;
      case 0x22: // "
        inString = true;
        break;
      default:
        break;
    }
  }
  return max;
}

function utf16Len(s: string): number {
  return s.length;
}

// yrs reads `len + 1` strings for JSON content after reserving `len as i32 as usize` slots, which fails when `len`
// overflows an i32: mirrored exactly.
function jsonStrings(d: D): number {
  let remaining = d.readLen() | 0;
  if (remaining < 0) {
    malformed("JSON content longer than yrs reserves");
  }
  let n = 0;
  while (remaining >= 0) {
    d.readString();
    n += 1;
    remaining -= 1;
  }
  // DIVERGENCE (Yjs): Yjs reads `len` strings here (not `len + 1`) and JSON-parses each, so everything after this
  // content would be read differently. Yjs 13 never writes this legacy content.
  d.diverge("legacy JSON content");
  return n;
}

function readType(d: D): void {
  const ref = d.readTypeRef();
  switch (ref) {
    case TYPE_REFS_XML_ELEMENT:
      d.readKey();
      return;
    case TYPE_REFS_XML_HOOK:
      // DIVERGENCE (Yjs): Yjs reads the hook's name (a key string) after the type ref; yrs reads nothing.
      d.diverge("an XML hook");
      return;
    case TYPE_REFS_ARRAY:
    case TYPE_REFS_MAP:
    case TYPE_REFS_TEXT:
    case TYPE_REFS_XML_FRAGMENT:
    case TYPE_REFS_XML_TEXT:
      return;
    case 7:
    case 9:
    case 15:
      return refuse({ kind: "Unsupported", what: "weak links, subdocuments and undefined types" });
    default:
      malformed("unknown shared type");
  }
}

function anyValues(d: D): [number, boolean, SpanValue] {
  const n = d.readLen();
  let value = GONE;
  for (let i = 0; i < n; i++) {
    value = SpanValue.and(value, skipAny(d));
  }
  return [n, false, value];
}

/** An open array or map: values still to read, and whether each is preceded by its key. */
interface Open {
  left: number;
  keyed: boolean;
}

// One `Any` value (yrs `Any::decode`), nested arrays and maps on an explicit stack bounded by MAX_VALUE_DEPTH;
// returns it as a span value (a whole number, else `Other`).
function skipAny(d: D): SpanValue {
  const tag = d.readU8();
  const level = openLevel(d, tag);
  if (level === null) return scalar(d, tag);
  const open: Open[] = [level];
  for (;;) {
    const top = open[open.length - 1];
    if (top === undefined) break;
    if (top.left === 0) {
      open.pop();
      continue;
    }
    top.left -= 1;
    const next = nextValue(d, top.keyed);
    if (next === null) continue;
    if (open.length >= MAX_VALUE_DEPTH) {
      refuse({ kind: "TooDeep", depth: open.length + 1 });
    }
    open.push(next);
  }
  return OTHER;
}

// The next value of an open array or map: read whole when a scalar, else the level it opens.
function nextValue(d: D, keyed: boolean): Open | null {
  if (keyed) d.readString();
  const tag = d.readU8();
  const level = openLevel(d, tag);
  if (level !== null) return level;
  scalar(d, tag);
  return null;
}

function openLevel(d: D, tag: number): Open | null {
  switch (tag) {
    case 118:
      return { left: d.readVarU64("a number that does not fit 64 bits"), keyed: true };
    case 117:
      return { left: d.readVarU64("a number that does not fit 64 bits"), keyed: false };
    default:
      return null;
  }
}

// One scalar value; numbers are kept as span values (JS `Number.isInteger`: a finite float with no fraction).
function scalar(d: D, tag: number): SpanValue {
  switch (tag) {
    case 127:
    case 126:
    case 121:
    case 120:
      return OTHER;
    case 125: {
      const n = d.readVarI64();
      return SpanValue.whole(n, n);
    }
    case 124:
      return whole(d.readF32());
    case 123:
      return whole(d.readF64());
    case 122: {
      if (d.no_bigint) refuse({ kind: "Unsupported", what: "bigint values" });
      const n = d.readI64();
      return SpanValue.whole(n, n);
    }
    case 119:
      d.readString();
      return OTHER;
    case 116:
      d.readBuf();
      return OTHER;
    default:
      return malformed("unknown value tag");
  }
}

function whole(f: number): SpanValue {
  const fits = Number.isFinite(f) && Math.trunc(f) === f && Math.abs(f) < 9.0e18;
  if (!fits) return OTHER;
  const n = f + 0; // `f as i64`: -0.0 is 0
  return SpanValue.whole(n, n);
}

function readDeleteSet(d: D): void {
  const clients = d.readVarU32();
  for (let c = 0; c < clients; c++) {
    clientId(d);
    const ranges = d.readVarU32();
    for (let r = 0; r < ranges; r++) {
      const clock = d.readDsClock();
      const len = d.readDsLen();
      if (clock + len > 0xffff_ffff) malformed("delete range overflow");
      // DIVERGENCE (Yjs): Yjs re-encodes an empty range past what the document holds as pending.
      // Its encoder throws on a zero length after the structs were applied. No writer produces one.
      if (len === 0) d.diverge("an empty delete range");
    }
  }
}

// `Any::from_json`: serde_json 1.0 (`from_str`, default features: no arbitrary precision, no float round trip)
// deserializing yrs's `Any`. Accepts exactly what that accepts; iterative, and only reached below 128 levels.

const U64_MAX = (1n << 64n) - 1n;
const I64_MAX = (1n << 63n) - 1n;
const I32_MAX = 2_147_483_647;
const I32_MIN = -2_147_483_648;
/** serde_json's `POW10`: `1e0` to `1e308`, each correctly rounded. */
const POW10: number[] = Array.from({ length: 309 }, (_, i) => Number(`1e${i}`));

const ARRAY = 1;
const OBJECT = 2;

/** Whether `Any::from_json(text)` (serde_json into yrs `Any`) succeeds. */
export function serdeJsonAny(text: string): boolean {
  return new SerdeJson(text).any();
}

class SerdeJson {
  i = 0;

  constructor(readonly text: string) {}

  private peek(): number {
    return this.i < this.text.length ? this.text.charCodeAt(this.i) : -1;
  }

  private ws(): number {
    for (;;) {
      const c = this.peek();
      if (c === 0x20 || c === 0x0a || c === 0x09 || c === 0x0d) {
        this.i += 1;
      } else {
        return c;
      }
    }
  }

  any(): boolean {
    const stack: number[] = [];
    for (;;) {
      // A value starts here.
      if (!this.value(stack)) return false;
      // A value ended: close containers until the next value starts.
      let more = false;
      while (!more) {
        const top = stack[stack.length - 1];
        const c = this.ws();
        if (top === undefined) return c === -1;
        if (c === -1) return false;
        if (top === ARRAY) {
          if (c === 0x5d) {
            this.i += 1;
            stack.pop();
            continue;
          }
          if (c !== 0x2c) return false;
          this.i += 1;
          const n = this.ws();
          if (n === -1 || n === 0x5d) return false;
          more = true;
        } else {
          if (c === 0x7d) {
            this.i += 1;
            stack.pop();
            continue;
          }
          if (c !== 0x2c) return false;
          this.i += 1;
          if (this.ws() !== 0x22) return false;
          if (!this.key()) return false;
          more = true;
        }
      }
    }
  }

  // One value, or the opening of a non-empty container (pushed on `stack`, its first value next).
  private value(stack: number[]): boolean {
    for (;;) {
      const c = this.ws();
      switch (c) {
        case -1:
          return false;
        case 0x6e: // n
          this.i += 1;
          return this.ident("ull");
        case 0x74: // t
          this.i += 1;
          return this.ident("rue");
        case 0x66: // f
          this.i += 1;
          return this.ident("alse");
        case 0x2d: // -
          this.i += 1;
          return this.integer(false);
        case 0x22: // "
          this.i += 1;
          return this.string();
        case 0x5b: {
          // [
          this.i += 1;
          const n = this.ws();
          if (n === -1) return false;
          if (n === 0x5d) {
            this.i += 1;
            return true;
          }
          stack.push(ARRAY);
          continue;
        }
        case 0x7b: {
          // {
          this.i += 1;
          const n = this.ws();
          if (n === -1) return false;
          if (n === 0x7d) {
            this.i += 1;
            return true;
          }
          if (n !== 0x22) return false;
          if (!this.key()) return false;
          stack.push(OBJECT);
          continue;
        }
        default:
          if (c >= 0x30 && c <= 0x39) return this.integer(true);
          return false;
      }
    }
  }

  // A map key (at its opening quote) and the colon after it.
  private key(): boolean {
    this.i += 1;
    if (!this.string()) return false;
    if (this.ws() !== 0x3a) return false;
    this.i += 1;
    return true;
  }

  private ident(rest: string): boolean {
    for (let k = 0; k < rest.length; k++) {
      if (this.peek() !== rest.charCodeAt(k)) return false;
      this.i += 1;
    }
    return true;
  }

  // A string after its opening quote, as `StrRead::parse_str` validates it.
  private string(): boolean {
    for (;;) {
      const c = this.peek();
      if (c === -1) return false;
      this.i += 1;
      if (c === 0x22) return true;
      if (c === 0x5c) {
        if (!this.escape()) return false;
      } else if (c < 0x20) {
        return false;
      }
    }
  }

  private escape(): boolean {
    const c = this.peek();
    if (c === -1) return false;
    this.i += 1;
    switch (c) {
      case 0x22:
      case 0x5c:
      case 0x2f:
      case 0x62:
      case 0x66:
      case 0x6e:
      case 0x72:
      case 0x74:
        return true;
      case 0x75:
        return this.unicodeEscape();
      default:
        return false;
    }
  }

  // Surrogates must pair: a trailing one alone, or a leading one not followed by `\u` and a trailing one, fails.
  private unicodeEscape(): boolean {
    const n = this.hex4();
    if (n < 0) return false;
    if (n >= 0xdc00 && n <= 0xdfff) return false;
    if (n < 0xd800 || n > 0xdbff) return true;
    if (this.peek() !== 0x5c) return false;
    this.i += 1;
    if (this.peek() !== 0x75) return false;
    this.i += 1;
    const n2 = this.hex4();
    return n2 >= 0xdc00 && n2 <= 0xdfff;
  }

  private hex4(): number {
    if (this.i + 4 > this.text.length) return -1;
    let n = 0;
    for (let k = 0; k < 4; k++) {
      const c = this.text.charCodeAt(this.i + k);
      let v: number;
      if (c >= 0x30 && c <= 0x39) v = c - 0x30;
      else if (c >= 0x61 && c <= 0x66) v = c - 0x61 + 10;
      else if (c >= 0x41 && c <= 0x46) v = c - 0x41 + 10;
      else return -1;
      n = n * 16 + v;
    }
    this.i += 4;
    return n;
  }

  private digit(): number {
    const c = this.peek();
    return c >= 0x30 && c <= 0x39 ? c - 0x30 : -1;
  }

  private integer(positive: boolean): boolean {
    const c = this.peek();
    if (c === -1) return false;
    this.i += 1;
    if (c === 0x30) {
      if (this.digit() >= 0) return false;
      return this.number(positive, 0n);
    }
    if (c < 0x31 || c > 0x39) return false;
    let significand = BigInt(c - 0x30);
    for (;;) {
      const d = this.digit();
      if (d < 0) return this.number(positive, significand);
      const grown = significand * 10n + BigInt(d);
      if (grown > U64_MAX) return this.longInteger(positive, significand);
      this.i += 1;
      significand = grown;
    }
  }

  private number(positive: boolean, significand: bigint): boolean {
    const c = this.peek();
    if (c === 0x2e) return this.decimal(positive, significand, 0);
    if (c === 0x65 || c === 0x45) return this.exponent(positive, significand, 0);
    // A whole number: negatives always fit (i64 or f64); a positive one goes through yrs's `visit_u64`,
    // which refuses what does not fit an i64.
    return !positive || significand <= I64_MAX;
  }

  private decimal(positive: boolean, start: bigint, before: number): boolean {
    let significand = start;
    this.i += 1;
    let after = 0;
    for (;;) {
      const d = this.digit();
      if (d < 0) break;
      const grown = significand * 10n + BigInt(d);
      if (grown > U64_MAX) return this.decimalOverflow(positive, significand, before + after);
      this.i += 1;
      significand = grown;
      after -= 1;
    }
    if (after === 0) return false;
    const exponent = before + after;
    const c = this.peek();
    if (c === 0x65 || c === 0x45) return this.exponent(positive, significand, exponent);
    return f64FromParts(significand, exponent);
  }

  private decimalOverflow(positive: boolean, significand: bigint, exponent: number): boolean {
    while (this.digit() >= 0) this.i += 1;
    const c = this.peek();
    if (c === 0x65 || c === 0x45) return this.exponent(positive, significand, exponent);
    return f64FromParts(significand, exponent);
  }

  private exponent(_positive: boolean, significand: bigint, starting: number): boolean {
    this.i += 1;
    let positiveExp = true;
    const sign = this.peek();
    if (sign === 0x2b) {
      this.i += 1;
    } else if (sign === 0x2d) {
      this.i += 1;
      positiveExp = false;
    }
    const first = this.digit();
    if (first < 0) return false;
    this.i += 1;
    let exp = first;
    for (;;) {
      const d = this.digit();
      if (d < 0) break;
      this.i += 1;
      if (exp * 10 + d > I32_MAX) {
        // `parse_exponent_overflow`: an error instead of infinity, else zero.
        if (significand !== 0n && positiveExp) return false;
        while (this.digit() >= 0) this.i += 1;
        return true;
      }
      exp = exp * 10 + d;
    }
    const final = positiveExp ? starting + exp : starting - exp;
    return f64FromParts(significand, Math.min(I32_MAX, Math.max(I32_MIN, final)));
  }

  private longInteger(positive: boolean, significand: bigint): boolean {
    let exponent = 0;
    for (;;) {
      const c = this.peek();
      if (c >= 0x30 && c <= 0x39) {
        this.i += 1;
        exponent += 1;
      } else if (c === 0x2e) {
        return this.decimal(positive, significand, exponent);
      } else if (c === 0x65 || c === 0x45) {
        return this.exponent(positive, significand, exponent);
      } else {
        return f64FromParts(significand, exponent);
      }
    }
  }
}

// serde_json's `f64_from_parts` without `float_roundtrip`: whether the value stays finite.
function f64FromParts(significand: bigint, start: number): boolean {
  let exponent = start;
  let f = Number(significand);
  for (;;) {
    const pow = POW10[Math.abs(exponent)];
    if (pow !== undefined) {
      if (exponent >= 0) {
        f *= pow;
        if (!Number.isFinite(f)) return false;
      } else {
        f /= pow;
      }
      return true;
    }
    if (f === 0) return true;
    if (exponent >= 0) return false;
    f /= 1e308;
    exponent += 308;
  }
}
