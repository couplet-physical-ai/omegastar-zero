// Units stream inline content as characters with marks or as inline atoms.
// Compare and slice with string offsets, avoiding per-character allocation.
// A multi-megabyte paragraph costs only a few copies of its text.
//
// Units are Unicode scalar values, matching Rust `chars()`.
// Rust compares and cuts at UTF-8 byte offsets backed off to character boundaries.
// This code uses UTF-16 offsets backed off to code point boundaries, never inside a surrogate pair.
// Both approaches find the same characters.
import type { Mark, Node } from "../model.ts";
import { nodeEq } from "../model.ts";
import { utf8Len } from "../rs.ts";

/** A run of text with one set of marks, or an inline atom. */
export type Piece =
  | { readonly kind: "Text"; readonly text: string; readonly marks: readonly Mark[] }
  | { readonly kind: "Atom"; readonly node: Node };

export const Piece = {
  Text(text: string, marks: readonly Mark[]): Piece {
    return { kind: "Text", text, marks };
  },
  Atom(node: Node): Piece {
    return { kind: "Atom", node };
  },
  /** Characters of a text run; 1 for an atom (Rust `Piece::units`). */
  units(p: Piece): number {
    return p.kind === "Text" ? cpCount(p.text, 0, p.text.length) : 1;
  },
} as const;

/** The nodes of an inline content as pieces (empty text skipped). */
export function pieces(nodes: readonly Node[]): Piece[] {
  const out: Piece[] = [];
  for (const n of nodes) {
    if (n.text !== undefined && n.isText()) {
      if (n.text.length > 0) out.push(Piece.Text(n.text, n.marks));
    } else {
      out.push(Piece.Atom(n));
    }
  }
  return out;
}

export function total(ps: readonly Piece[]): number {
  let n = 0;
  for (const p of ps) n += Piece.units(p);
  return n;
}

function marksEq(a: readonly Mark[], b: readonly Mark[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!(a[i] as Mark).eq(b[i] as Mark)) return false;
  return true;
}

/** Units of the longest common prefix. */
export function commonPrefix(a: readonly Piece[], b: readonly Piece[]): number {
  let i = 0;
  let j = 0;
  let oa = 0;
  let ob = 0;
  let units = 0;
  for (;;) {
    const pa = a[i];
    const pb = b[j];
    if (pa === undefined || pb === undefined) break;
    if (pa.kind === "Text" && pb.kind === "Text" && marksEq(pa.marks, pb.marks)) {
      const n = prefixUnits(pa.text, oa, pb.text, ob);
      units += cpCount(pa.text, oa, oa + n);
      oa += n;
      ob += n;
      if (oa < pa.text.length && ob < pb.text.length) break;
    } else if (pa.kind === "Atom" && pb.kind === "Atom" && nodeEq(pa.node, pb.node)) {
      oa = 1;
      ob = 1;
      units += 1;
    } else {
      break;
    }
    if (oa >= len(pa)) {
      i += 1;
      oa = 0;
    }
    if (ob >= len(pb)) {
      j += 1;
      ob = 0;
    }
  }
  return units;
}

/** Units of the longest common suffix, at most `max`. */
export function commonSuffix(a: readonly Piece[], b: readonly Piece[], max: number): number {
  let i = a.length;
  let j = b.length;
  let ea = end(a, i);
  let eb = end(b, j);
  let units = 0;
  while (units < max && i > 0 && j > 0) {
    const pa = a[i - 1];
    const pb = b[j - 1];
    if (pa === undefined || pb === undefined) break;
    const step = suffixStep(pa, pb, ea, eb, max - units);
    if (step === undefined) break;
    ea -= step[0];
    eb -= step[1];
    units += step[2];
    if (ea > 0 && eb > 0) break;
    [i, ea] = back(a, i, ea);
    [j, eb] = back(b, j, eb);
  }
  return units;
}

/** The common suffix of two pieces ending at offsets `ea`/`eb`: units of each taken and characters; none if none. */
function suffixStep(pa: Piece, pb: Piece, ea: number, eb: number, left: number): [number, number, number] | undefined {
  if (pa.kind === "Text" && pb.kind === "Text" && marksEq(pa.marks, pb.marks)) {
    const n = suffixUnits(pa.text, ea, pb.text, eb, left);
    return [n, n, cpCount(pa.text, ea - n, ea)];
  }
  if (pa.kind === "Atom" && pb.kind === "Atom" && nodeEq(pa.node, pb.node)) return [ea, eb, 1];
  return undefined;
}

/** Steps to the previous piece once piece `i - 1` is used up. */
function back(ps: readonly Piece[], i: number, e: number): [number, number] {
  return e === 0 ? [i - 1, end(ps, i - 1)] : [i, e];
}

function len(p: Piece): number {
  return p.kind === "Text" ? p.text.length : 1;
}

function end(ps: readonly Piece[], i: number): number {
  const p = i > 0 ? ps[i - 1] : undefined;
  return p === undefined ? 0 : len(p);
}

function isHigh(c: number): boolean {
  return c >= 0xd800 && c <= 0xdbff;
}

function isLow(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}

/** True when offset `i` of `s` is not inside a surrogate pair (Rust `is_char_boundary`). */
function isBoundary(s: string, i: number): boolean {
  return i <= 0 || i >= s.length || !(isHigh(s.charCodeAt(i - 1)) && isLow(s.charCodeAt(i)));
}

/** Characters (code points) of `s` between UTF-16 offsets `from` and `to`. */
function cpCount(s: string, from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to; i++) {
    if (isHigh(s.charCodeAt(i)) && i + 1 < to && isLow(s.charCodeAt(i + 1))) i++;
    n++;
  }
  return n;
}

/** UTF-16 length of the character at offset `i` of `s`. */
function charLen(s: string, i: number): number {
  return isHigh(s.charCodeAt(i)) && i + 1 < s.length && isLow(s.charCodeAt(i + 1)) ? 2 : 1;
}

/** Common prefix of `a[oa..]` and `b[ob..]` in UTF-16 units, backed off to a character boundary. */
function prefixUnits(a: string, oa: number, b: string, ob: number): number {
  const lim = Math.min(a.length - oa, b.length - ob);
  let n = 0;
  while (n < lim && a.charCodeAt(oa + n) === b.charCodeAt(ob + n)) n++;
  while (n > 0 && !isBoundary(a, oa + n)) n--;
  return n;
}

/** Common suffix of `a[..ea]` and `b[..eb]` of at most `maxChars` characters, on a character boundary. */
function suffixUnits(a: string, ea: number, b: string, eb: number, maxChars: number): number {
  const lim = Math.min(ea, eb);
  let n = 0;
  while (n < lim && a.charCodeAt(ea - 1 - n) === b.charCodeAt(eb - 1 - n)) n++;
  let start = ea - n;
  while (start < ea && !isBoundary(a, start)) start++;
  const count = cpCount(a, start, ea);
  let skip = Math.max(0, count - maxChars);
  let cut = start;
  while (skip > 0 && cut < ea) {
    cut += charLen(a, cut);
    skip--;
  }
  return ea - cut;
}

/** The pieces covering units `[from, to)`. */
export function slice(ps: readonly Piece[], from: number, to: number): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  for (const p of ps) {
    const n = Piece.units(p);
    const lo = Math.max(from, at);
    const hi = Math.min(to, at + n);
    if (lo < hi) out.push(sub(p, lo - at, hi - at));
    at += n;
    if (at >= to) break;
  }
  return out;
}

function sub(p: Piece, lo: number, hi: number): Piece {
  return p.kind === "Text" ? Piece.Text(charRange(p.text, lo, hi), p.marks) : p;
}

/** `s` from character `lo` to character `hi`. */
export function charRange(s: string, lo: number, hi: number): string {
  let i = 0;
  let cp = 0;
  while (cp < lo && i < s.length) {
    i += charLen(s, i);
    cp++;
  }
  const a = i;
  if (hi <= lo) return "";
  while (cp < hi && i < s.length) {
    i += charLen(s, i);
    cp++;
  }
  return s.slice(a, i);
}

/** Where `needle` (text pieces) occurs in `hay` within units `[from, to)`, as a unit offset. */
export function find(hay: readonly Piece[], needle: readonly Piece[], from: number, to: number): number | undefined {
  const want = total(needle);
  if (want === 0) return from;
  const flat = slice(hay, from, to)
    .map((p) => (p.kind === "Text" ? p.text : "\u{FFFC}"))
    .join("");
  const text = needle.map((p) => (p.kind === "Text" ? p.text : "\u{FFFC}")).join("");
  let start = 0;
  // Characters before `counted` (a UTF-16 offset into `flat`), kept as the search moves right.
  let counted = 0;
  let chars = 0;
  for (;;) {
    const hit = start > flat.length ? -1 : flat.indexOf(text, start);
    if (hit < 0) return undefined;
    chars += cpCount(flat, counted, hit);
    counted = hit;
    const at = from + chars;
    if (sameUnits(slice(hay, at, at + want), needle)) return at;
    start = hit + (hit < flat.length ? charLen(flat, hit) : 1);
  }
}

/** True when two piece lists hold the same units. */
export function sameUnits(a: readonly Piece[], b: readonly Piece[]): boolean {
  const ta = total(a);
  return ta === total(b) && commonPrefix(a, b) === ta;
}

/** A document's text offset unit (yrs `OffsetKind`): Yjs documents count UTF-16 units; yrs defaults to bytes. */
export type OffsetKind = "Bytes" | "Utf16";
export const OffsetKind = {
  Bytes: "Bytes",
  Utf16: "Utf16",
} as const;

const U32_MAX = 0xffff_ffff;

/**
 * Length of `ps` in the selected offset unit: UTF-8 bytes (`Bytes`) or UTF-16 units (`Utf16`).
 * The default is UTF-16, which Yjs counts.
 * The Rust server defaults to UTF-8 bytes for yrs.
 */
export function offsetLen(ps: readonly Piece[]): number;
export function offsetLen(kind: OffsetKind, ps: readonly Piece[]): number;
export function offsetLen(a: OffsetKind | readonly Piece[], b?: readonly Piece[]): number {
  const kind: OffsetKind = typeof a === "string" ? a : OffsetKind.Utf16;
  const ps: readonly Piece[] = typeof a === "string" ? (b ?? []) : a;
  let n = 0;
  for (const p of ps) {
    if (p.kind === "Atom") n += 1;
    else n += kind === OffsetKind.Bytes ? utf8Len(p.text) : p.text.length;
  }
  return Math.min(n, U32_MAX);
}
