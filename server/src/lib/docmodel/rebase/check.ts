// The conflict pass: every node of the three documents against the rules in the README, before anything is built.
import { BlockConflict, ConflictKind } from "./mod.ts";
import type { Side } from "./side.ts";
import { ROOT, type Tree, ownEq } from "./tree.ts";

/** Conflicts in the order found, one per block id. */
export class Conflicts {
  list: BlockConflict[] = [];
  private seen = new Set<string>();

  static default(): Conflicts {
    return new Conflicts();
  }

  add(id: string, kind: ConflictKind): void {
    if (this.seen.has(id)) return;
    this.seen.add(id);
    this.list.push(new BlockConflict(id, kind));
  }

  isEmpty(): boolean {
    return this.list.length === 0;
  }
}

export class Check {
  /** For each base node the agent deleted, the outermost deleted node above it (itself if its parent stays). */
  delRoot: number[];

  constructor(
    public b: Tree,
    public m: Side,
    public c: Side,
  ) {
    const len = b.nodes.length;
    const delRoot: number[] = [];
    for (let i = 0; i < len; i++) delRoot.push(i);
    for (let i = 1; i < len; i++) {
      const p = b.parent(i);
      if (p === undefined || p === ROOT || m.t.id(b.idOf(p)) !== undefined) continue;
      const r = delRoot[p];
      if (r !== undefined) delRoot[i] = r;
    }
    this.delRoot = delRoot;
  }

  run(out: Conflicts): void {
    for (let bi = 1; bi < this.b.nodes.length; bi++) this.baseNode(bi, out);
    for (let mi = 1; mi < this.m.t.nodes.length; mi++) this.mineNode(mi, out);
    for (let ci = 1; ci < this.c.t.nodes.length; ci++) this.currentNode(ci, out);
  }

  private baseNode(bi: number, out: Conflicts): void {
    const id = this.b.idOf(bi);
    const mi = this.m.t.id(id);
    const ci = this.c.t.id(id);
    if (mi !== undefined && ci !== undefined) {
      this.keptByBoth(id, mi, ci, out);
    } else if (mi !== undefined && ci === undefined) {
      if (this.m.ownAt(mi) || this.m.movedAt(mi)) out.add(id, ConflictKind.ChangedDeleted);
    } else if (mi === undefined && ci !== undefined) {
      if (this.c.ownAt(ci) || this.c.movedAt(ci)) this.deletedChanged(bi, out);
    } else {
      this.goneFromBoth(bi, id, out);
    }
  }

  /** Own content changed differently, a retyped container whose other side changed inside, or moved by both. */
  private keptByBoth(id: string, mi: number, ci: number, out: Conflicts): void {
    const me = this.m.t.get(mi);
    const ce = this.c.t.get(ci);
    if (me === undefined || ce === undefined) return;
    const own = this.m.ownAt(mi) && this.c.ownAt(ci) && !ownEq(me, ce);
    const retyped = me.node.type !== ce.node.type && this.m.dirtyAt(mi) && this.c.dirtyAt(ci);
    const moved = this.m.movedAt(mi) && this.c.movedAt(ci) && !this.samePlace(mi, ci);
    if (own || retyped || moved) out.add(id, ConflictKind.BothChanged);
  }

  private samePlace(mi: number, ci: number): boolean {
    return parentId(this.m, mi) === parentId(this.c, ci) && this.m.t.prevId(mi) === this.c.t.prevId(ci);
  }

  private deletedChanged(bi: number, out: Conflicts): void {
    const root = this.delRoot[bi] ?? bi;
    out.add(this.b.idOf(root), ConflictKind.DeletedChanged);
  }

  /** Not tracked on either side: fine unless one side moved it into a leaf (a table) the other did not. */
  private goneFromBoth(bi: number, id: string, out: Conflicts): void {
    const a = owner(this.m, id);
    const b = owner(this.c, id);
    if (a !== undefined && b !== undefined) {
      if (a !== b) out.add(id, ConflictKind.BothChanged);
    } else if (a === undefined && b !== undefined) {
      this.deletedChanged(bi, out);
    } else if (a !== undefined && b === undefined) {
      out.add(id, ConflictKind.ChangedDeleted);
    }
  }

  /** The agent placed it (new or moved): both sides created the id, or its parent is gone from current. */
  private mineNode(mi: number, out: Conflicts): void {
    const id = this.m.t.idOf(mi);
    const isNew = this.m.baseOf(mi) === undefined;
    if (isNew && this.c.t.id(id) !== undefined) out.add(id, ConflictKind.BothChanged);
    if (!(isNew || this.m.movedAt(mi))) return;
    const p = this.m.t.parent(mi);
    const parent = p !== undefined && p !== ROOT && this.m.baseOf(p) !== undefined ? p : undefined;
    if (parent !== undefined && this.c.t.id(this.m.t.idOf(parent)) === undefined) {
      out.add(id, ConflictKind.AnchorGone);
    }
  }

  /** A node current placed (new, or where the agent left it) inside a block the agent deleted. */
  private currentNode(ci: number, out: Conflicts): void {
    const placed = inCurrentPlace(this.m, this.c, ci);
    const p = this.c.t.parent(ci);
    if (p === undefined || !placed || p === ROOT) return;
    const pb = this.c.baseOf(p);
    if (pb === undefined) return;
    if (this.m.t.id(this.c.t.idOf(p)) === undefined) this.deletedChanged(pb, out);
  }
}

/** Current's node `ci` stays where current has it: new in current, or a node the agent kept and did not move. */
export function inCurrentPlace(m: Side, c: Side, ci: number): boolean {
  if (c.baseOf(ci) === undefined) return true;
  const mi = m.t.id(c.t.idOf(ci));
  return mi !== undefined && m.stays(mi);
}

function parentId(s: Side, i: number): string | undefined {
  const p = s.t.parent(i);
  return p === undefined ? undefined : s.t.idOf(p);
}

/** The id of the leaf holding `id` inside it. */
function owner(s: Side, id: string): string | undefined {
  const l = s.t.inner(id);
  return l === undefined ? undefined : s.t.idOf(l);
}
