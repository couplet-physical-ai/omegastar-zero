/**
 * A lib0-v1 update read by Yjs's own decoder (`Y.decodeUpdate`), as the structs the depth index measures.
 * The engine applies what this decoder reads, so the measure bounds what it integrates.
 * Decoding is iterative except for nested `Any` values, where a stack overflow means a value nested too deep.
 *
 * A few one-line checks keep yrs's refusals where Yjs would take the bytes.
 * Those marked DIVERGENCE guard what Yjs would integrate unmeasured, or fail on after integrating.
 * They are reported, not thrown, so a depth refusal in the same batch comes first (see [`Read`]).
 */

import * as decoding from "lib0/decoding";
import * as Y from "yjs";

import { MAX_VALUE_DEPTH, type Refusal } from "../depth.ts";

/** `(client, clock)` of one element. */
export type Id = [client: number, clock: number];

/** Yjs client ids are 53-bit numbers; lib0 reads larger ones rounded, so they are refused. */
const CLIENT_LIMIT = 2 ** 53;
/** yrs counts clocks in 32 bits. */
const CLOCK_LIMIT = 0xffff_ffff;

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

/**
 * An update's structs, and the first place where the bytes need a refusal that the depth rules do not make.
 * Depth refusals are thrown at once; such a divergence is only reported, and the caller refuses it as malformed.
 */
export interface Read {
  structs: Struct[];
  divergence: string | null;
}

/**
 * Every struct of a whole lib0-v1 update, as Yjs reads it; an update Yjs cannot read is refused.
 * With `no_bigint`, a bigint value anywhere is refused too. Throws [`Refused`].
 */
export function read(bytes: Uint8Array, no_bigint: boolean): Read {
  const [update, rest] = decode(bytes);
  let divergence: string | null = null;
  const out: Struct[] = [];
  const seen = new Set<number>();
  let lists = 0;
  let next: Id = [-1, 0];
  for (const s of update.structs) {
    const client = clientId(s.id.client);
    const clock = s.id.clock;
    const len = s.length;
    if (client !== next[0] || clock !== next[1]) {
      // yrs refused a client listed twice, and Yjs's apply keeps only its last block list.
      if (seen.has(client)) malformed("a client listed twice");
      seen.add(client);
      lists += 1;
    }
    next = [client, clock + len];
    if (clock + len > CLOCK_LIMIT) malformed("clock overflow");
    if (len === 0) {
      // DIVERGENCE (Yjs): yrs drops an empty block, and Yjs integrates one at the end of a client's clocks.
      // Its struct search then fails on that client, and a snapshot of the document fails to load.
      if (!(s instanceof Y.Skip)) divergence ??= s instanceof Y.GC ? "an empty GC block" : "an empty item";
      continue;
    }
    let kind = s instanceof Y.Skip ? SKIP : GC;
    if (s instanceof Y.Item) {
      const [is_type, value, diverged] = content(s.content, no_bigint);
      divergence ??= diverged;
      const { origin, right, parent, key } = placement(s);
      kind = { kind: "Item", is_type, origin, right, parent, key, value };
    }
    out.push({ client, clock, len, kind });
  }
  // yrs refused a block list without blocks.
  // The count also finds a client's second list that continues its first, which Yjs's apply would keep alone.
  if (lists !== decoding.readVarUint(decoding.createDecoder(bytes))) {
    malformed("a client listed twice or without a block");
  }
  for (const [client, ranges] of update.ds.clients) {
    clientId(client);
    for (const { clock, len } of ranges) {
      if (clock + len > CLOCK_LIMIT) malformed("delete range overflow");
      // DIVERGENCE (Yjs): an empty range makes its apply throw after the structs were integrated.
      if (len === 0) divergence ??= "an empty delete range";
    }
  }
  // Yjs ignores bytes after the delete set, and yrs refused them.
  if (decoding.hasContent(rest)) malformed("trailing bytes after the update");
  return { structs: out, divergence };
}

/** Yjs's lib0-v1 update decoder; the last one made keeps its read position for [`decode`]. */
class UpdateReader extends Y.UpdateDecoderV1 {
  static last: decoding.Decoder | null = null;

  constructor(decoder: decoding.Decoder) {
    super(decoder);
    UpdateReader.last = decoder;
  }
}

// The update as `Y.decodeUpdate` reads it, and the decoder at the position where Yjs stopped reading.
function decode(bytes: Uint8Array): [ReturnType<typeof Y.decodeUpdate>, decoding.Decoder] {
  try {
    const update = Y.decodeUpdateV2(bytes, UpdateReader);
    return [update, UpdateReader.last as decoding.Decoder];
  } catch (e) {
    // lib0 reads nested values recursively: running out of stack means nested too deep.
    if (e instanceof RangeError && /call stack/i.test(e.message)) {
      refuse({ kind: "TooDeep", depth: MAX_VALUE_DEPTH + 1 });
    }
    return malformed(e instanceof Error ? e.message : String(e));
  } finally {
    UpdateReader.last = null;
  }
}

function clientId(client: number): number {
  return client < CLIENT_LIMIT ? client : malformed("client id over 53 bits");
}

function id(x: Y.ID | null): Id | null {
  return x === null ? null : [clientId(x.client), x.clock];
}

// yrs's rule: an item with neither origin names its parent, and maybe its key in a map.
function placement(item: Y.Item): { origin: Id | null; right: Id | null; parent: Parent; key: SpanKey | null } {
  const origin = id(item.origin);
  const right = id(item.rightOrigin);
  if (origin !== null || right !== null) return { origin, right, parent: INHERITED, key: null };
  const named = item.parent as unknown;
  const parent: Parent = typeof named === "string" ? ROOT : { kind: "Of", id: id(named as Y.ID) as Id };
  return { origin, right, parent, key: item.parentSub === null ? null : SpanKey.of(item.parentSub) };
}

// Whether the content is a shared type, its span value, and why it needs a refusal the depth rules do not make.
function content(c: Y.Item["content"], no_bigint: boolean): [boolean, SpanValue, string | null] {
  if (c instanceof Y.ContentDeleted) return [false, GONE, null];
  if (c instanceof Y.ContentDoc) return refuse({ kind: "Unsupported", what: "subdocuments" });
  if (c instanceof Y.ContentType) {
    // DIVERGENCE (Yjs): it reads an XML hook's name, and yrs reads none.
    return [true, OTHER, c.type instanceof Y.XmlHook ? "an XML hook" : null];
  }
  // DIVERGENCE (Yjs): it reads `len` strings of legacy JSON content, and yrs reads `len + 1`.
  if (c instanceof Y.ContentJSON) return [false, OTHER, "legacy JSON content"];
  if (c instanceof Y.ContentAny) return [false, anyValues(c.arr, no_bigint), null];
  if (c instanceof Y.ContentEmbed) return [false, OTHER, jsonValue(c.embed)];
  if (c instanceof Y.ContentFormat) return [false, OTHER, jsonValue(c.value)];
  return [false, OTHER, null];
}

// The values of one `Any` content, as a span value: whole numbers at the top level, else `Other`.
function anyValues(values: unknown[], no_bigint: boolean): SpanValue {
  let value = GONE;
  for (const v of values) {
    const shape = shapeOf(v);
    if (shape.depth > MAX_VALUE_DEPTH) refuse({ kind: "TooDeep", depth: MAX_VALUE_DEPTH + 1 });
    if (shape.bigint && no_bigint) refuse({ kind: "Unsupported", what: "bigint values" });
    value = SpanValue.and(value, shape.depth === 0 ? whole(v) : OTHER);
  }
  return value;
}

// An embed or format value (JSON text that Yjs parsed). serde_json, which yrs parses it with, stops at 128 levels.
// It also refuses what `JSON.parse` turns into a non-finite number or a lone surrogate.
function jsonValue(v: unknown): string | null {
  const shape = shapeOf(v);
  if (shape.depth >= MAX_VALUE_DEPTH) refuse({ kind: "TooDeep", depth: shape.depth });
  return shape.json ? null : "a JSON value serde_json refuses";
}

/** Nesting of arrays and maps in a decoded value, whether it holds a bigint, and whether serde_json takes it. */
interface Shape {
  depth: number;
  bigint: boolean;
  json: boolean;
}

// Walks a decoded value on an explicit stack.
function shapeOf(v: unknown): Shape {
  const shape: Shape = { depth: 0, bigint: false, json: true };
  const stack: [unknown, number][] = [[v, 0]];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [x, d] = top;
    if (typeof x === "bigint") shape.bigint = true;
    else if (typeof x === "string") shape.json &&= x.isWellFormed();
    else if (typeof x === "number") shape.json &&= Number.isFinite(x);
    else if (x !== null && typeof x === "object" && !(x instanceof Uint8Array)) {
      shape.depth = Math.max(shape.depth, d + 1);
      if (Array.isArray(x)) {
        for (const c of x) stack.push([c, d + 1]);
      } else {
        for (const [k, c] of Object.entries(x)) {
          shape.json &&= k.isWellFormed();
          stack.push([c, d + 1]);
        }
      }
    }
  }
  return shape;
}

// A top-level number as yrs's `f64 as i64` keeps it: whole and in range, else `Other`.
function whole(v: unknown): SpanValue {
  const n = typeof v === "bigint" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || Math.trunc(n) !== n || Math.abs(n) >= 9.0e18) return OTHER;
  return SpanValue.whole(n + 0, n + 0);
}
