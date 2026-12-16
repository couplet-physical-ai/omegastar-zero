// A space's page tree as the sidebar needs it: children by parent in position order, the visible rows for the
// expanded set (flattened for the virtual list), ancestors, and positions between two siblings for optimistic moves.

import type { TreeNode } from "./types";

export interface TreeIndex {
  byId: Map<string, TreeNode>;
  /** Children in order; the key "" holds the top level. */
  children: Map<string, TreeNode[]>;
}

const parentKey = (id: string | null) => id ?? "";
const byPosition = (a: TreeNode, b: TreeNode) => (a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : 1);

const cache = new WeakMap<readonly TreeNode[], TreeIndex>();

/** Built once per tree answer (10,000 nodes: a few milliseconds). */
export function indexTree(nodes: readonly TreeNode[]): TreeIndex {
  const hit = cache.get(nodes);
  if (hit) return hit;
  const byId = new Map<string, TreeNode>();
  const children = new Map<string, TreeNode[]>();
  for (const n of nodes) {
    byId.set(n.id, n);
    const k = parentKey(n.parent_id);
    const list = children.get(k);
    if (list) list.push(n);
    else children.set(k, [n]);
  }
  // A node whose parent isn't in the tree (restricted from you, or mid-move) shows at the top level.
  for (const n of nodes) {
    if (n.parent_id && !byId.has(n.parent_id)) {
      const top = children.get("") ?? [];
      top.push(n);
      children.set("", top);
      const orphaned = children.get(n.parent_id);
      if (orphaned) children.set(n.parent_id, orphaned.filter((x) => x !== n));
    }
  }
  for (const list of children.values()) list.sort(byPosition);
  const out = { byId, children };
  cache.set(nodes, out);
  return out;
}

export const childrenOf = (ix: TreeIndex, id: string | null): TreeNode[] => ix.children.get(parentKey(id)) ?? [];

export interface Row {
  node: TreeNode;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}

/** The rows on screen: the top level, and the children of every expanded row, depth first. */
export function visibleRows(ix: TreeIndex, expanded: ReadonlySet<string>): Row[] {
  const out: Row[] = [];
  const stack: { id: string | null; depth: number; i: number }[] = [{ id: null, depth: 0, i: 0 }];
  while (stack.length) {
    const top = stack[stack.length - 1];
    const kids = childrenOf(ix, top!.id);
    if (top!.i >= kids.length) {
      stack.pop();
      continue;
    }
    const node = kids[top!.i++];
    const hasChildren = (ix.children.get(node!.id)?.length ?? 0) > 0 || node!.child_count > 0;
    const open = hasChildren && expanded.has(node!.id);
    out.push({ node: node!, depth: top!.depth, hasChildren, expanded: open });
    if (open) stack.push({ id: node!.id, depth: top!.depth + 1, i: 0 });
  }
  return out;
}

/** The page's ancestors, top first (not the page itself). */
export function ancestorsOf(ix: TreeIndex, id: string): TreeNode[] {
  const out: TreeNode[] = [];
  const seen = new Set<string>([id]);
  for (let p = ix.byId.get(id)?.parent_id ?? null; p && !seen.has(p); ) {
    seen.add(p);
    const n = ix.byId.get(p);
    if (!n) break;
    out.unshift(n);
    p = n.parent_id;
  }
  return out;
}

/** Whether `id` is `of` or inside it (a page can't move into its own subtree). */
export function isWithin(ix: TreeIndex, id: string, of: string): boolean {
  for (let cur: string | null = id, guard = 0; cur && guard < 10_000; guard++) {
    if (cur === of) return true;
    cur = ix.byId.get(cur)?.parent_id ?? null;
  }
  return false;
}

/** Pages on the path from the top to `id`, itself included (the top level is 1; null, above it, is 0). */
export function depthOf(ix: TreeIndex, id: string | null): number {
  let d = 0;
  for (let cur = id; cur && d < 10_000; d++) cur = ix.byId.get(cur)?.parent_id ?? null;
  return d;
}

/** Levels in the subtree of `id`, itself included (a page with no pages under it is 1). */
export function heightOf(ix: TreeIndex, id: string): number {
  let h = 0;
  for (let level = [id]; level.length && h < 10_000; h++) level = level.flatMap((p) => childrenOf(ix, p).map((c) => c.id));
  return h;
}

/** Whether putting `height` levels under `parent` would go past `max` (no max known: never). */
export const tooDeep = (ix: TreeIndex, parent: string | null, height: number, max: number | null | undefined) =>
  !!max && depthOf(ix, parent) + height > max;

// Positions are fractional-index strings (base 62 digits read as a fraction, compared as plain strings).
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = DIGITS.length;

/** A position strictly between `a` and `b` (null = the open end); never ends in "0", so never equals either. */
export function positionBetween(a: string | null, b: string | null): string {
  const lo = a ?? "";
  let hi: string | null = b;
  if (hi !== null && lo >= hi) hi = null; // out of order: land just after `a`
  let out = "";
  for (let i = 0; i < 64; i++) {
    const da = i < lo.length ? DIGITS.indexOf(lo[i]!) : 0;
    const db = hi !== null && i < hi.length ? DIGITS.indexOf(hi[i]!) : BASE;
    if (da === db) {
      out += DIGITS[da];
      continue;
    }
    const mid = Math.floor((da + db) / 2);
    if (mid > da) return out + DIGITS[mid];
    out += DIGITS[da];
    hi = null; // past this digit anything above `a` is below `b`
  }
  return `${out}V`;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
