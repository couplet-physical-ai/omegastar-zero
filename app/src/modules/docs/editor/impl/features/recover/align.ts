// Content side of the recovery: a textblock's text in ProseMirror offsets, and how much of each typed piece a block
// rebuilt from someone else's copy (a Turn into, a move) still holds, and where the rest goes back in.
import type { Node as PMNode } from "@tiptap/pm/model";
import { matches } from "./diff";

/** Inline nodes count as one character each, so string offsets are ProseMirror offsets inside the block. */
export const ATOM = "\uFFFC";
const MAX_EDITS = 600;
/** Most characters the mover may have typed between two of this client's (a fixed typo, a word). */
const MAX_GAP = 16;
/** A piece found after other new text must match this many characters to count (fewer may be chance). */
const MIN_LOOSE = 3;

/** A stretch of this client's own typing in the block's last seen text: same Yjs client, consecutive clocks. */
export interface Piece {
  off: number;
  len: number;
  clock: number;
  client: number;
}

/** `kept` characters of the piece are still in the block; the rest goes back in at offset `at`, unless `doubt`:
 * then the block may hold it already, and it goes to the notice instead (a duplicate is worse than a notice). */
export interface Placed {
  kept: number;
  at: number;
  doubt: boolean;
}

/** What Yjs proves about the block's text (later.ts). `after(m, a, b)`: every character in w[a, b), which touches
 * w[m] on one side, was typed after w[m] existed. `author(at)`: the client that wrote w[at] (null: an inline atom). */
export interface Proof {
  after(m: number, a: number, b: number): boolean;
  author(at: number): number | null;
}

const NO_PROOF: Proof = { after: () => false, author: () => null };

export function blockText(node: PMNode): string {
  let out = "";
  node.forEach((child) => {
    out += child.isText ? (child.text ?? "") : ATOM.repeat(child.nodeSize);
  });
  return out;
}

/** The base without the pieces' characters, and where each remaining character sat in the base. */
function others(base: string, pieces: readonly Piece[]): { text: string; from: number[] } {
  const mine = new Uint8Array(base.length);
  for (const p of pieces) mine.fill(1, p.off, p.off + p.len);
  const from: number[] = [];
  for (let i = 0; i < base.length; i += 1) if (!mine[i]) from.push(i);
  return { text: from.map((i) => base[i]).join(""), from };
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
/** The code point at UTF-16 offset `i`, as a string (two units for an astral one). */
const cpAt = (s: string, i: number): string => (isHigh(s.charCodeAt(i)) ? s.slice(i, i + 2) : s[i]!);
/** Whether the first `k` units of `text` end on a code point boundary. */
const whole = (text: string, k: number): boolean => k <= 0 || !isHigh(text.charCodeAt(k - 1)) || k >= text.length;

/** The code points of `s` and the UTF-16 offset each starts at. */
function codePoints(s: string): { cp: Int32Array; at: Int32Array } {
  const cp = new Int32Array(s.length);
  const at = new Int32Array(s.length);
  let n = 0;
  for (let i = 0; i < s.length; i += cp[n - 1]! > 0xffff ? 2 : 1) {
    cp[n] = s.codePointAt(i) ?? 0;
    at[n++] = i;
  }
  return { cp: cp.subarray(0, n), at: at.subarray(0, n) };
}

/** For each base offset, the new offset of the other text at it (-1 for typed pieces and for removed text). The diff
 * runs on code points, so both halves of a surrogate pair move together and no place falls inside one. */
function placesOf(base: string, pieces: readonly Piece[], w: string): Int32Array | null {
  const o = others(base, pieces);
  const a = codePoints(o.text);
  const b = codePoints(w);
  const m = matches(a.cp, b.cp, MAX_EDITS);
  if (!m) return null;
  const out = new Int32Array(base.length).fill(-1);
  m.forEach((j, i) => {
    if (j < 0) return;
    for (let u = 0; u < (a.cp[i]! > 0xffff ? 2 : 1); u += 1) out[o.from[a.at[i]! + u]!] = b.at[j]! + u;
  });
  return out;
}

/** Where a piece may sit in the new text: after the other text before it, before the other text after it. */
function zone(places: Int32Array, p: Piece, end: number): [number, number] {
  let lo = 0;
  for (let i = p.off - 1; i >= 0 && !lo; i -= 1) if (places[i]! >= 0) lo = places[i]! + 1;
  let hi = end;
  for (let i = p.off + p.len; i < places.length && hi === end; i += 1) if (places[i]! >= 0) hi = places[i]!;
  return [lo, Math.max(lo, hi)];
}

type Held = { q: number; k: number; end: number };

/** w[at] sits at the place `c`: right at it, or past a gap typed after it existed. A peer's recovery may have typed
 * others' old text back into that gap, so past the zone's end `hi` only w[at] itself must not be others' text. */
const atPlace = (x: Ctx, c: number, hi: number, at: number): boolean =>
  at === c ? at < hi : (at < hi || !x.taken[at]) && x.proof.after(at, c, at);

/** Where the piece's first character `ch` sits at its place, or -1. */
function anchor(x: Ctx, c: number, hi: number, ch: string): number {
  for (let at = x.w.indexOf(ch, c); at >= 0 && at - c <= MAX_GAP; at = x.w.indexOf(ch, at + 1)) if (atPlace(x, c, hi, at)) return at;
  return -1;
}

/** The first offset at or after `at` that holds others' old text (the end of a piece found there). */
function nextTaken(x: Ctx, at: number): number {
  let i = at;
  while (i < x.w.length && !x.taken[i]) i += 1;
  return i;
}

/** How much of `text` w[j, hi) holds as a prefix, in order (the mover may have typed inside it), in whole code points. */
function prefix(w: string, j0: number, hi: number, text: string): Held {
  let j = j0;
  let k = 0;
  let q = j0;
  while (k < text.length) {
    const ch = cpAt(text, k);
    const at = w.indexOf(ch, j);
    if (at < 0 || at >= hi || at - j > MAX_GAP) break;
    if (!k) q = at;
    k += ch.length;
    j = at + ch.length;
  }
  return { q, k, end: k ? j : j0 };
}

interface Ctx {
  base: string;
  w: string;
  places: Int32Array;
  /** 1 where `w` holds others' old text (per the diff). */
  taken: Uint8Array;
  /** Per piece: where the next piece, right after it in the base, was found at its place (-1: not). */
  next: Int32Array;
  proof: Proof;
}

const textOf = (base: string, p: Piece) => base.slice(p.off, p.off + p.len);

/** Each piece's search range, the previous piece's end feeding the next; `step` returns where the piece ended. */
function walk(x: Ctx, pieces: readonly Piece[], step: (p: Piece, from: number, hi: number, i: number) => number): void {
  let c = 0;
  pieces.forEach((p, i) => {
    const [lo, hi] = zone(x.places, p, x.w.length);
    c = step(p, Math.min(Math.max(c, lo), hi), hi, i);
  });
}

/** The length of the longest prefix of `text`, in whole code points, that ends right at `e` and starts at or after `c`. */
function prefixEndingAt(w: string, c: number, e: number, text: string): number {
  for (let s = w.indexOf(text[0]!, Math.max(c, e - text.length)); s >= 0 && s < e; s = w.indexOf(text[0]!, s + 1)) if (whole(text, e - s) && w.startsWith(text.slice(0, e - s), s)) return e - s;
  return 0;
}

/** Where the text right after the piece in the base sits now: others' text at `hi`, or our next piece; -1: unknown. */
function rightEdge(x: Ctx, p: Piece, hi: number, i: number): number {
  return x.places[p.off + p.len] === hi ? hi : x.next[i]!;
}

/** The piece's longest prefix right before the text after it, or before text typed there later: Yjs hands a peer
 * our typing in order, so a peer that saw part of the piece saw a prefix. */
function rightAnchor(x: Ctx, p: Piece, c: number, r: number): Held | null {
  const text = textOf(x.base, p);
  for (let e = r; e > c && r - e <= MAX_GAP; e -= 1) {
    const k = e === r || x.proof.after(e - 1, e, r) ? prefixEndingAt(x.w, c, e, text) : 0;
    if (k) return { q: e - k, k, end: e };
  }
  return null;
}

/** The piece's longest prefix at its place: right after the text before it (`c`), or right before the text after. */
function anchored(x: Ctx, p: Piece, c: number, hi: number, i: number): Held | null {
  const a = anchor(x, c, hi, cpAt(x.base, p.off));
  const l = a >= 0 ? prefix(x.w, a, a < hi ? hi : nextTaken(x, a), textOf(x.base, p)) : null;
  if (l && l.k === p.len) return l;
  const e = rightEdge(x, p, hi, i);
  const r = e >= 0 ? rightAnchor(x, p, c, e) : null;
  return r && (!l || r.k > l.k) ? r : l;
}

/** Per client, the clock below which it provably had our typing; `top`: the most any copier of ours here had. */
interface Known {
  by: Map<number, number>;
  top: number;
}

const had = (k: Known, who: number | null): number => (who === null ? 0 : (k.by.get(who) ?? 0));

/** Yjs delivers one client's changes in order, so a client had all our typing below a clock its items name (`seen`)
 * or below the end of a copy it wrote of ours at its place. */
function knowledge(x: Ctx, pieces: readonly Piece[], seen: ReadonlyMap<number, number>, starts: Int32Array): Known {
  const k: Known = { by: new Map(seen), top: 0 };
  const copiers = new Set<number>();
  walk(x, pieces, (p, from, hi, i) => {
    const h = anchored(x, p, from, hi, i);
    starts[i] = h ? h.q : -1;
    const who = h ? x.proof.author(h.q) : null;
    if (!h || who === null || who === p.client) return h ? h.end : from;
    k.by.set(who, Math.max(had(k, who), p.clock + h.k));
    copiers.add(who);
    return h.end;
  });
  copiers.forEach((who) => (k.top = Math.max(k.top, had(k, who))));
  return k;
}

type Found = Held & { doubt: boolean };

/** Whether a prefix found past other new text is ours: long enough, ours still, or written by one who had it. */
function ours(x: Ctx, p: Piece, h: Held, k: Known): boolean {
  if (h.k >= MIN_LOOSE) return true;
  const who = h.k ? x.proof.author(h.q) : null;
  return who !== null && (who === p.client || p.clock < had(k, who));
}

/** The piece's prefix at its place, else past other new text when `ours`. Else two characters of it found there (all of
 * a one-character piece) are in doubt: someone who had them may have typed around them, or typed the same letters. */
function held(x: Ctx, p: Piece, c: number, hi: number, k: Known, i: number): Found {
  const a = anchored(x, p, c, hi, i);
  if (a) return { ...a, doubt: false };
  const h = prefix(x.w, c, hi, textOf(x.base, p));
  if (ours(x, p, h, k)) return { ...h, doubt: false };
  return { q: c, k: 0, end: c, doubt: h.k >= Math.min(2, p.len) };
}

/** The runs of the block's text that are neither others' old text nor a held piece. */
function newRuns(w: string, taken: Uint8Array, spans: readonly [number, number][]): string[] {
  const known = taken.slice();
  for (const [a, b] of spans) known.fill(1, a, b);
  const out: string[] = [];
  for (let i = 0, from = 0; i <= w.length; i += 1) {
    if (i < w.length && !known[i]) continue;
    if (i > from) out.push(w.slice(from, i));
    from = i + 1;
  }
  return out;
}

function gramsOf(runs: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const r of runs) for (let i = 0; i + MIN_LOOSE <= r.length; i += 1) out.add(r.slice(i, i + MIN_LOOSE));
  return out;
}

/** Whether new text holds the whole rest, or MIN_LOOSE characters of it in a row. */
function heldElsewhere(rest: string, runs: readonly string[], grams: Set<string>): boolean {
  if (rest.length <= MIN_LOOSE) return runs.some((r) => r.includes(rest));
  for (let j = 0; j + MIN_LOOSE <= rest.length; j += 1) if (grams.has(rest.slice(j, j + MIN_LOOSE))) return true;
  return false;
}

/** A missing rest the block holds as new text somewhere else was put there by someone who had it (an agent's
 * rewrite that moved words): putting it back would double it. */
function moved(base: string, pieces: readonly Piece[], placed: Placed[], runs: readonly string[]): void {
  const grams = gramsOf(runs);
  pieces.forEach((p, i) => {
    const rest = base.slice(p.off + placed[i]!.kept, p.off + p.len);
    if (rest && !placed[i]!.doubt) placed[i]!.doubt = heldElsewhere(rest, runs, grams);
  });
}

function context(base: string, pieces: readonly Piece[], w: string, places: Int32Array, proof: Proof): Ctx {
  const taken = new Uint8Array(w.length);
  for (const at of places) if (at >= 0) taken[at] = 1;
  return { base, w, places, taken, next: new Int32Array(pieces.length).fill(-1), proof };
}

/** Per piece: how much of it `w` still holds and where the rest goes back. `seen`: per peer, the clock below which it
 * had our typing. A rest a copier of ours here provably had is gone on purpose (deleted, moved): it is in doubt. */
export function align(base: string, pieces: readonly Piece[], w: string, seen: ReadonlyMap<number, number> = new Map(), proof: Proof = NO_PROOF): Placed[] {
  const places = placesOf(base, pieces, w);
  if (!places) return pieces.map((p) => ({ kept: 0, at: Math.min(p.off, w.length), doubt: true }));
  const x = context(base, pieces, w, places, proof);
  const starts = new Int32Array(pieces.length);
  const known = knowledge(x, pieces, seen, starts);
  pieces.forEach((p, i) => (x.next[i] = pieces[i + 1]?.off === p.off + p.len ? starts[i + 1]! : -1));
  const spans: [number, number][] = [];
  const out: Placed[] = [];
  walk(x, pieces, (p, from, hi, i) => {
    const h = held(x, p, from, hi, known, i);
    spans.push([h.q, h.end]);
    out.push({ kept: h.k, at: h.end, doubt: h.doubt || (h.k < p.len && p.clock + h.k < known.top) });
    return h.end;
  });
  moved(base, pieces, out, newRuns(w, x.taken, spans));
  return out;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
