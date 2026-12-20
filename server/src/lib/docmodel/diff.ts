// Top-level block diff between two versions (history compare), matched by blockId.
import { nodeEq, nodeToJson } from "./model.ts";
import type { Doc, Node } from "./model.ts";
import type { JsonObject } from "./json.ts";
import { longestIncreasing } from "./yjs/mod.ts";

export type ChangeKind = "added" | "removed" | "changed" | "moved";
export const ChangeKind = {
  Added: "added",
  Removed: "removed",
  Changed: "changed",
  /** The block moved (its content may also have changed: compare `before` and `after`). */
  Moved: "moved",
} as const satisfies Record<string, ChangeKind>;

/** One block that differs between `a` and `b`, in reading order of `b` (serde names equal these fields). */
export interface BlockChange {
  change: ChangeKind;
  blockId: string | null;
  beforeIndex: number | null;
  afterIndex: number | null;
  before: Node | null;
  after: Node | null;
}

/**
 * Map keys sort recursively.
 * With `serde_json::to_value(&BlockChange)`, every key uses byte order; nested nodes use `nodeToJson`.
 * Direct text output via `serde_json::to_string` or axum `Json` preserves the struct's field order.
 * That order matches `JSON.stringify` on `BlockChange`, with nested nodes serialized through `Node.toJSON`.
 */
export function blockChangeToJson(c: BlockChange): JsonObject {
  return {
    after: c.after === null ? null : nodeToJson(c.after),
    afterIndex: c.afterIndex,
    before: c.before === null ? null : nodeToJson(c.before),
    beforeIndex: c.beforeIndex,
    blockId: c.blockId,
    change: c.change,
  };
}

/** The changed, added, removed and moved top-level blocks from `a` to `b`. Unchanged blocks are omitted. */
export function diff(a: Doc, b: Doc): BlockChange[] {
  const old = a.blocks();
  const next = b.blocks();
  const inNew = new Map<string, number>();
  next.forEach((n, j) => {
    const id = n.blockId();
    if (id !== undefined) inNew.set(id, j);
  });
  const pairs: [number, number][] = [];
  old.forEach((o, i) => {
    const id = o.blockId();
    const j = id === undefined ? undefined : inNew.get(id);
    if (j !== undefined) pairs.push([i, j]);
  });
  const steady: [number, number][] = longestIncreasing(pairs);
  const matchedNew = new Map<number, number>(pairs.map(([i, j]) => [j, i]));
  const steadyOld = new Set<number>(steady.map((p) => p[0]));
  const steadyByNew = new Map<number, number>(steady.map(([i, j]) => [j, i]));
  const matchedOld = new Set<number>(pairs.map((p) => p[0]));
  const out: BlockChange[] = [];
  let nextOld = 0;
  next.forEach((n, j) => {
    const i = steadyByNew.get(j);
    if (i !== undefined) {
      pushRemoved(out, old, matchedOld, nextOld, i);
      nextOld = i + 1;
    }
    pushNew(out, old, j, n, matchedNew.get(j), steadyOld);
  });
  pushRemoved(out, old, matchedOld, nextOld, old.length);
  return out;
}

function pushNew(
  out: BlockChange[],
  old: readonly Node[],
  j: number,
  n: Node,
  from: number | undefined,
  steady: ReadonlySet<number>,
): void {
  let change: ChangeKind;
  if (from === undefined) change = ChangeKind.Added;
  else if (!steady.has(from)) change = ChangeKind.Moved;
  else {
    const was = old[from];
    if (was !== undefined && nodeEq(was, n)) return;
    change = ChangeKind.Changed;
  }
  const before = from === undefined ? undefined : old[from];
  out.push({
    change,
    blockId: n.blockId() ?? null,
    beforeIndex: from ?? null,
    afterIndex: j,
    before: before === undefined ? null : before.clone(),
    after: n.clone(),
  });
}

function pushRemoved(
  out: BlockChange[],
  old: readonly Node[],
  matchedOld: ReadonlySet<number>,
  start: number,
  end: number,
): void {
  for (let i = start; i < end; i++) {
    if (matchedOld.has(i)) continue;
    const node = old[i];
    if (node === undefined) continue;
    out.push({
      change: ChangeKind.Removed,
      blockId: node.blockId() ?? null,
      beforeIndex: i,
      afterIndex: null,
      before: node.clone(),
      after: null,
    });
  }
}
