// Plans a parent's structural edit: choose deleted children and insertion slots for new nodes.
// Slot `s` precedes old child `s`; the last slot is the end.
// Unread children and reduced holders stay in place.
import type * as Y from "yjs";
import type { Node } from "../../model.ts";
import { insertNode } from "../emit.ts";
import { holds, withoutHeld } from "../held.ts";
import type { Kids } from "../kids.ts";
import type { Cx } from "../write.ts";

export class Plan {
  constructor(
    private readonly deletes: boolean[],
    readonly slots: Node[][],
  ) {}

  /** Per old child: deleted (with everything inside). */
  deleted(): readonly boolean[] {
    return this.deletes;
  }
}

/**
 * New nodes between paired children use the slot of a deleted or reduced child with one of their ids, if available.
 * Otherwise, place them after the previous paired child.
 * After the last paired child, place them at the end, after unread children.
 */
export function plan(
  kids: Kids,
  [pair, reduce]: [readonly (number | undefined)[], readonly boolean[]],
  newNodes: readonly Node[],
): Plan {
  const n = kids.kids.length;
  const gone = (k: number): boolean => {
    const kid = kids.kids[k];
    return k < pair.length && pair[k] === undefined && kid !== undefined && kid.old.kind !== "Keep";
  };
  const del: boolean[] = [];
  const left: boolean[] = [];
  for (let k = 0; k < n; k++) {
    left.push(gone(k));
    del.push(gone(k) && !(reduce[k] ?? false));
  }
  const pairs: [number, number][] = [];
  pair.forEach((j, k) => {
    if (j !== undefined) pairs.push([k, j]);
  });
  const slots: Node[][] = Array.from({ length: n + 1 }, (): Node[] => []);
  let prev: [number, number] | undefined;
  for (let g = 0; g <= pairs.length; g++) {
    const next = pairs[g];
    const [ka, ja] = prev === undefined ? [0, 0] : [prev[0] + 1, prev[1] + 1];
    const [kb, jb] = next ?? [n, newNodes.length];
    const span = ja <= jb && jb <= newNodes.length ? newNodes.slice(ja, jb) : [];
    const k = recreated(kids, left, [ka, kb], span);
    const slot = k !== undefined ? k : next !== undefined ? ka : n;
    slots[slot]?.push(...span);
    prev = next;
  }
  return new Plan(del, slots);
}

/** The first unpaired read child in `[a, b)` whose blockId one of `span` carries. */
function recreated(
  kids: Kids,
  left: readonly boolean[],
  [a, b]: [number, number],
  span: readonly Node[],
): number | undefined {
  const ids = new Set<string>();
  for (const n of span) {
    const id = n.blockId();
    if (id !== undefined) ids.add(id);
  }
  if (ids.size === 0) return undefined;
  for (let k = a; k < b; k++) {
    if (left[k] !== true) continue;
    const id = kids.node(k)?.blockId();
    if (id !== undefined && ids.has(id)) return k;
  }
  return undefined;
}

/** Applies a plan back to front, so every index still counts only untouched children; deletions go in ranges. */
export function execute(cx: Cx, parent: Y.XmlFragment, p: Plan): void {
  let pending: [number, number] | undefined;
  for (let s = p.slots.length - 1; s >= 0; s--) {
    const slot = p.slots[s];
    if (slot !== undefined && slot.length > 0) {
      flush(parent, pending);
      pending = undefined;
      for (let i = slot.length - 1; i >= 0; i--) insertNew(cx, parent, s, slot[i] as Node);
    }
    if (s === 0 || p.deleted()[s - 1] !== true) continue;
    const k = s - 1;
    if (pending !== undefined && pending[0] === k + 1) {
      pending = [k, pending[1] + 1];
    } else {
      flush(parent, pending);
      pending = [k, 1];
    }
  }
  flush(parent, pending);
}

/** Inserts a new block. If an unread element holds its id, assign a fresh id to keep ids unique. */
function insertNew(cx: Cx, parent: Y.XmlFragment, at: number, node: Node): void {
  const el = holds(node, cx.held) ? insertNode(parent, at, withoutHeld(node, cx.held)) : insertNode(parent, at, node);
  cx.keep.inserted(el);
}

function flush(parent: Y.XmlFragment, range: [number, number] | undefined): void {
  if (range === undefined) return;
  const [at, len] = range;
  if (at + len <= parent.length) parent.delete(at, len);
}
