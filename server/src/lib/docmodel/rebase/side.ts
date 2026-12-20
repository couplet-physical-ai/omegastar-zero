// Track each side's content, sibling position and subtree changes against the base.
// A longest increasing subsequence keeps the most nodes in place, as in `writeY`.
import { longestIncreasing } from "../yjs/mod.ts";
import { ROOT, type Tree, idsEq, ownEq } from "./tree.ts";

export class Side {
  /** The base node with the same id. */
  base: (number | undefined)[];
  /** Own content (kind and attrs; a leaf's whole content) differs from the base, or there is no base node. */
  own: boolean[];
  /** In the base too, but under another parent or out of order among the siblings both keep. */
  moved: boolean[];
  /** The subtree differs from the base's. */
  dirty: boolean[];

  constructor(
    public t: Tree,
    b: Tree,
  ) {
    const n = t.nodes.length;
    const base: (number | undefined)[] = [];
    for (let i = 0; i < n; i++) base.push(i === ROOT ? ROOT : b.id(t.idOf(i)));
    this.base = base;
    const own: boolean[] = [];
    for (let i = 0; i < n; i++) own.push(ownChanged(t, b, i, base[i]));
    this.own = own;
    this.moved = Array.from({ length: n }, () => false);
    this.dirty = Array.from({ length: n }, () => false);
    for (let p = 0; p < n; p++) this.markMoves(b, p);
    for (let i = n - 1; i >= 0; i--) this.dirty[i] = this.subtreeChanged(b, i);
  }

  baseOf(i: number): number | undefined {
    return this.base[i];
  }

  ownAt(i: number): boolean {
    return this.own[i] ?? true;
  }

  movedAt(i: number): boolean {
    return this.moved[i] ?? false;
  }

  dirtyAt(i: number): boolean {
    return this.dirty[i] ?? true;
  }

  /** The node is in the base and this side did not move it. */
  stays(i: number): boolean {
    return this.baseOf(i) !== undefined && !this.movedAt(i);
  }

  /**
   * Children also present under the base parent stay put when they fall on the longest run in base order. Children
   * from elsewhere or out of order are marked moved.
   */
  private markMoves(b: Tree, p: number): void {
    const pb = this.baseOf(p);
    const kids = this.t.kids(p);
    const pairs: [number, number][] = [];
    kids.forEach((kid, k) => {
      const x = this.baseOf(kid);
      const e = x === undefined ? undefined : b.get(x);
      if (e !== undefined && e.parent !== undefined && e.parent === pb) pairs.push([k, e.pos]);
    });
    const keep = Array.from({ length: kids.length }, () => false);
    for (const [k] of longestIncreasing(pairs)) {
      if (k < keep.length) keep[k] = true;
    }
    kids.forEach((kid, k) => {
      const moved = this.baseOf(kid) !== undefined && !(keep[k] ?? false);
      if (kid < this.moved.length) this.moved[kid] = moved;
    });
  }

  private subtreeChanged(b: Tree, i: number): boolean {
    const bi = this.baseOf(i);
    if (bi === undefined) return true;
    return this.ownAt(i) || !idsEq(this.t.kidIds(i), b.kidIds(bi)) || this.t.kids(i).some((k) => this.dirtyAt(k));
  }
}

function ownChanged(t: Tree, b: Tree, i: number, base: number | undefined): boolean {
  const e = t.get(i);
  const be = base === undefined ? undefined : b.get(base);
  return e === undefined || be === undefined ? true : !ownEq(e, be);
}
