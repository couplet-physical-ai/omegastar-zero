// Where opaque textblock children go in new inline content, and the editable windows between them. The write
// (`updateInline`) and pre-write check (`unreadKids`) use the same placements.
import type { Seg } from "../text.ts";
import { type Piece, commonPrefix, commonSuffix, find, sameUnits, slice, total } from "../units.ts";

/**
 * The common prefix `p` and suffix `s` of old (`ot`) and new (`nt`) content, measured in units. Prefix wins.
 * `alt` is the changed old window `[a, b)` when suffix alignment is used instead.
 */
export class Cut {
  constructor(
    public p: number,
    public s: number,
    public ot: number,
    public nt: number,
    public alt: [number, number],
  ) {}

  /** The cut of two contents; `undefined` when they hold the same units. */
  static of(oldAll: readonly Piece[], newAll: readonly Piece[]): Cut | undefined {
    const [ot, nt] = [total(oldAll), total(newAll)];
    const p = commonPrefix(oldAll, newAll);
    if (p === ot && p === nt) return undefined;
    const min = Math.min(ot, nt);
    const full = commonSuffix(oldAll, newAll, min);
    const s = Math.min(full, min - p);
    const alt: [number, number] = [Math.min(p, min - full), ot - full];
    return new Cut(p, s, ot, nt, alt);
  }

  /**
   * True when the change lies wholly after or wholly before old units `[start, end)` in both alignments, so
   * the content there keeps the context on its other side. A pure insertion at it is on neither side.
   */
  oneSided([start, end]: [number, number]): boolean {
    const sides: [number, number][] = [[this.p, this.ot - this.s], this.alt];
    const after = ([a, b]: [number, number]): boolean => a > end || (a === end && a < b);
    const before = ([a, b]: [number, number]): boolean => b < start || (b === start && a < b);
    return sides.every(after) || sides.every(before);
  }
}

/**
 * One opaque child: its index, start in new content, and whether its read text (`@Ana`) is still there. Also records
 * whether a hint placed it and whether the edit touches it (`oneSided`).
 */
export class Placed {
  constructor(
    public i: number,
    public start: number,
    public found: boolean,
    public hinted: boolean,
    public touched: boolean,
  ) {}
}

/** Editable children `[ys, ye)` between opaque ones, and the new units `[na, nb)` that replace them. */
export class Window {
  constructor(
    public ys: number,
    public ye: number,
    public na: number,
    public nb: number,
  ) {}
}

/**
 * Places each opaque child in new content. Prefer its hinted offset or old position in a common prefix or suffix.
 * If neither applies, search for its text; empty text uses the edit start.
 */
export function placements(
  segs: readonly Seg[],
  olds: readonly (readonly Piece[])[],
  newAll: readonly Piece[],
  cut: Cut,
  hints: readonly (number | undefined)[],
): Placed[] {
  const out: Placed[] = [];
  let [na, at] = [0, 0];
  const n0 = Math.min(segs.length, olds.length);
  for (let i = 0; i < n0; i++) {
    const seg = segs[i] as Seg;
    const old = olds[i] as readonly Piece[];
    const n = total(old);
    if (seg.kind === "Opaque") {
      const h = hints[i];
      const hinted = h === undefined ? undefined : Math.min(Math.max(h, na), Math.max(cut.nt, na));
      const start = hinted ?? place(old, [at, at + n], newAll, cut, na);
      const f = textFound(old, newAll, start);
      na = f ? start + n : start;
      const touched = !cut.oneSided([at, at + n]);
      out.push(new Placed(i, start, f, hinted !== undefined, touched));
    }
    at += n;
  }
  return out;
}

/** The windows between placed opaque children (`count` children in all). */
export function windows(
  placed: readonly Placed[],
  olds: readonly (readonly Piece[])[],
  count: number,
  cut: Cut,
): Window[] {
  const out: Window[] = [];
  let [ys, na] = [0, 0];
  for (const p of placed) {
    out.push(new Window(ys, p.i, na, p.start));
    const old = olds[p.i];
    const n = p.found ? (old === undefined ? 0 : total(old)) : 0;
    [ys, na] = [p.i + 1, p.start + n];
  }
  out.push(new Window(ys, count, na, cut.nt));
  return out;
}

/** Where an opaque child with old units `[a, b)` starts in the new content, at or after `lo`. */
function place(old: readonly Piece[], [a, b]: [number, number], newAll: readonly Piece[], cut: Cut, lo: number): number {
  if (b <= cut.p) return Math.max(a, lo);
  if (a >= cut.ot - cut.s) return Math.max(a + cut.nt - cut.ot, lo);
  const from = Math.max(lo, cut.p);
  return find(newAll, old, from, cut.nt - cut.s) ?? from;
}

function textFound(old: readonly Piece[], newAll: readonly Piece[], start: number): boolean {
  return sameUnits(slice(newAll, start, start + total(old)), old);
}
