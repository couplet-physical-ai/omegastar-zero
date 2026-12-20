// `rebaseRead` treats content that current cannot read as a typist's change when it was absent from the base.
// Examples include unknown or lossy inline content, unknown or unreadable blocks, and the budget cut.
// If the agent also changes that block, the result is `BothChanged`.
import * as json from "../json.ts";
import type { Damage } from "../yjs/mod.ts";
import type { Conflicts } from "./check.ts";
import { ConflictKind } from "./mod.ts";
import type { Side } from "./side.ts";
import { type Tree, idsEq } from "./tree.ts";

/**
 * Every block the read names as holding unread content: lossy inline content, unknown elements, unreadable
 * blocks and the budget cut (`Damage.holders`).
 */
function holders(d: Damage): Set<string> {
  const out = new Set<string>();
  for (const [k] of json.sortedMapEntries(d.lossy)) out.add(k);
  for (const u of d.unknown) if (u.inBlock !== undefined) out.add(u.inBlock);
  for (const [, v] of json.sortedMapEntries(d.holders)) out.add(v);
  return out;
}

/** Holders in current that were not holders in the base. */
export function newHolders(base: Damage, current: Damage): string[] {
  const before = holders(base);
  return [...holders(current)].filter((h) => !before.has(h));
}

/** A holder inside a leaf (a table cell paragraph) is changed through that leaf, and named by it. */
export function check(b: Tree, m: Side, fresh: readonly string[], out: Conflicts): void {
  for (const h of fresh) {
    const bi = b.id(h) ?? b.inner(h);
    if (bi === undefined) continue;
    if (changedByAgent(b, m, bi)) out.add(b.idOf(bi), ConflictKind.BothChanged);
  }
}

/** Deleted, moved, own content or child list changed. */
function changedByAgent(b: Tree, m: Side, bi: number): boolean {
  const mi = m.t.id(b.idOf(bi));
  if (mi === undefined) return true;
  return m.ownAt(mi) || m.movedAt(mi) || !idsEq(m.t.kidIds(mi), b.kidIds(bi));
}
