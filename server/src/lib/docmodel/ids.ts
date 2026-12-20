// Block ids: filled when missing, re-issued when duplicated (the first occurrence in document order keeps its id).
import * as json from "./json.ts";
import type { Node } from "./model.ts";
import type { Schema } from "./schema.ts";
import { utf8 } from "./rs.ts";

/** Ids are base-36 digits, `[0-9a-z]`. */
const RADIX = 36;
const ID_LEN = 10;
const DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz";

const GOLDEN = 0x9e3779b97f4a7c15n;
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;

const u64 = (x: bigint): bigint => BigInt.asUintN(64, x);

/** This thread's splitmix64 state (Rust `thread_local!`); `undefined`: the CSPRNG. */
let SEEDED: bigint | undefined;

/**
 * Tests only: fresh ids come from a splitmix64 stream seeded with `seed`.
 * With `undefined`, ids use the CSPRNG. Property cases reproduce from their seed. The product never calls it.
 */
export function seedNewBlockIds(seed: bigint | number | undefined): void {
  SEEDED = seed === undefined ? undefined : u64(BigInt(seed));
}

function seededBytes(): Uint8Array | undefined {
  if (SEEDED === undefined) return undefined;
  let x = SEEDED;
  const out = new Uint8Array(16);
  for (let half = 0; half < 2; half++) {
    x = u64(x + GOLDEN);
    let z = x;
    z = u64((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
    z = u64((z ^ (z >> 27n)) * 0x94d049bb133111ebn);
    z = z ^ (z >> 31n);
    for (let i = 0; i < 8; i++) {
      out[half * 8 + i] = Number((z >> BigInt(8 * i)) & 0xffn);
    }
  }
  SEEDED = x;
  return out;
}

/** `Uuid::new_v4().into_bytes()`: 16 CSPRNG bytes with the version (4) and variant (RFC 4122) bits set. */
function uuidV4Bytes(): Uint8Array {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  return b;
}

/** A fresh block id: 10 characters of `[0-9a-z]` from the OS CSPRNG (via uuid v4), like the editor's `newBlockId`. */
export function newBlockId(): string {
  const bytes = seededBytes() ?? uuidV4Bytes();
  let out = "";
  for (let i = 0; i < ID_LEN; i++) out += DIGITS[(bytes[i] as number) % RADIX];
  return out;
}

/** A block id derived from a Yjs item id, so a block without one reads the same id every time. */
export function derivedBlockId(client: bigint | number, clock: number): string {
  // 64-bit wrapping arithmetic on two unsigned 32-bit halves (BigInt costs ~10x more on large pages).
  let cLo: number;
  let cHi: number;
  if (typeof client === "number" && Number.isSafeInteger(client) && client >= 0) {
    cLo = client >>> 0;
    cHi = Math.floor(client / 4294967296);
  } else {
    const c = u64(BigInt(client));
    cLo = Number(c & 0xffffffffn);
    cHi = Number(c >> 32n);
  }
  const k = Number.isSafeInteger(clock) ? clock >>> 0 : Number(BigInt.asUintN(32, BigInt(clock)));
  let hi = 0xcbf29ce4;
  let lo = 0x84222325;
  for (let i = 0; i < 12; i++) {
    const word = i < 4 ? cLo : i < 8 ? cHi : k;
    lo = (lo ^ ((word >>> (8 * (i & 3))) & 0xff)) >>> 0;
    // h * 0x100000001b3 = h * 0x1b3 + (h << 40)
    mul64(hi, lo, 0, 0x1b3);
    hi = (mulHi + ((lo << 8) >>> 0)) >>> 0;
    lo = mulLo;
  }
  let out = "";
  for (let i = 0; i < ID_LEN; i++) {
    // h % 36, then h /= 36
    const qHi = Math.floor(hi / RADIX);
    const rest = (hi % RADIX) * 4294967296 + lo;
    out += DIGITS[rest % RADIX];
    hi = qHi;
    lo = Math.floor(rest / RADIX) >>> 0;
    // h ^= h.rotate_left(29) * GOLDEN
    const rHi = ((hi << 29) | (lo >>> 3)) >>> 0;
    const rLo = ((lo << 29) | (hi >>> 3)) >>> 0;
    mul64(rHi, rLo, 0x9e3779b9, 0x7f4a7c15);
    hi = (hi ^ mulHi) >>> 0;
    lo = (lo ^ mulLo) >>> 0;
  }
  return out;
}

let mulHi = 0;
let mulLo = 0;

/** `(aHi:aLo) * (bHi:bLo)` modulo 2^64 into `mulHi:mulLo` (unsigned 32-bit halves). */
function mul64(aHi: number, aLo: number, bHi: number, bLo: number): void {
  const a0 = aLo & 0xffff;
  const a1 = aLo >>> 16;
  const b0 = bLo & 0xffff;
  const b1 = bLo >>> 16;
  const p00 = a0 * b0;
  const p01 = a0 * b1;
  const p10 = a1 * b0;
  const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
  const lo = ((mid & 0xffff) * 65536 + (p00 & 0xffff)) >>> 0;
  const carry = Math.floor(mid / 65536) + Math.floor(p01 / 65536) + Math.floor(p10 / 65536) + a1 * b1;
  mulHi = (carry + Math.imul(aHi, bLo) + Math.imul(aLo, bHi)) >>> 0;
  mulLo = lo;
}

function isIdByte(c: number): boolean {
  return (
    (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x2d || c === 0x5f
  );
}

/** True when `s` matches the schema's blockId pattern (`^[A-Za-z0-9_-]{6,64}$`). */
export function isBlockId(s: string): boolean {
  // Every accepted byte is ASCII, so UTF-16 units equal bytes whenever the answer is true.
  if (s.length < 6 || s.length > 64) return false;
  for (let i = 0; i < s.length; i++) if (!isIdByte(s.charCodeAt(i))) return false;
  return true;
}

/** Ids already used in a document plus the policy to fill the rest. */
export class IdFiller {
  private seen: Set<string>;
  /** Ids a fresh id must not take though no node here keeps them (a stored page's deleted blocks). */
  avoid: Set<string> = new Set();
  /** Derive new ids from the previous id in document order instead of the CSPRNG (stable re-reads). */
  deterministic = false;
  private last = "";

  constructor(seen: Iterable<string> = []) {
    this.seen = new Set(seen);
  }

  /** `IdFiller::default()`. */
  static default(): IdFiller {
    return new IdFiller();
  }

  /** Ids that new ones must not collide with (ops inserting into an existing doc). */
  static withExisting(ids: Iterable<string>): IdFiller {
    return new IdFiller(ids);
  }

  /** Fills `blockId` on `node` and its descendants (pre-order, so the first duplicate keeps its id). */
  fill(schema: Schema, node: Node): void {
    if (schema.hasBlockId(node.type)) {
      const cur = node.blockId();
      const id = cur !== undefined && isBlockId(cur) && !this.seen.has(cur) ? cur : this.fresh();
      this.seen.add(id);
      this.last = id;
      json.set(node.attrs, "blockId", id);
    }
    for (const child of node.content) this.fill(schema, child);
  }

  private fresh(): string {
    let salt = 0;
    for (;;) {
      salt = (salt + 1) >>> 0;
      const id = this.deterministic ? derivedFrom(this.last, salt) : newBlockId();
      if (!this.seen.has(id) && !this.avoid.has(id)) return id;
    }
  }
}

function isAsciiAlnum(c: string): boolean {
  const n = c.charCodeAt(0);
  return c.length === 1 && ((n >= 0x30 && n <= 0x39) || (n >= 0x41 && n <= 0x5a) || (n >= 0x61 && n <= 0x7a));
}

/** `"Q3 Plan: Goals & risks"` → `"q3-plan-goals-risks"` (ASCII, at most 48 characters). */
export function slug(text: string): string {
  let out = "";
  outer: for (const ch of text) {
    // Rust's `char::to_lowercase` is context-free. JS differs for lone final sigma only in non-ASCII results,
    // which never reach the slug.
    for (const c of ch.toLowerCase()) {
      if (isAsciiAlnum(c)) out += c;
      else if (out !== "" && !out.endsWith("-")) out += "-";
      if (out.length >= 48) break outer;
    }
  }
  return out.replace(/-+$/, "");
}

function derivedFrom(anchor: string, salt: number): string {
  let h = FNV_OFFSET;
  for (const b of utf8(anchor)) {
    h ^= BigInt(b);
    h = u64(h * FNV_PRIME);
  }
  return derivedBlockId(h, salt);
}
