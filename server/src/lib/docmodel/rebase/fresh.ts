// Reissue ids on blocks added by the agent when they collide with ids added since the base.
// This includes ids from another writer or deterministic ids from an earlier write-back.
// Reissue them before comparing the trees.
import { newBlockId } from "../ids.ts";
import * as json from "../json.ts";
import { Doc, type Node } from "../model.ts";
import type { Tree } from "./tree.ts";

export function freshIds(b: Tree, mine: Doc, c: Tree): Doc {
  const all = new Set<string>();
  const clash = new Set<string>();
  collect(mine.root(), all, (id) => !b.has(id) && c.has(id), clash);
  if (clash.size === 0) return mine;
  const root = mine.root().clone();
  const taken = (id: string): boolean => all.has(id) || b.has(id) || c.has(id);
  rename(root, clash, taken);
  return new Doc(root);
}

function collect(n: Node, all: Set<string>, bad: (id: string) => boolean, clash: Set<string>): void {
  const id = n.blockId();
  if (id !== undefined) {
    all.add(id);
    if (bad(id)) clash.add(id);
  }
  for (const k of n.content) collect(k, all, bad, clash);
}

function rename(n: Node, clash: Set<string>, taken: (id: string) => boolean): void {
  const id = n.blockId();
  if (id !== undefined && clash.has(id)) {
    let fresh = newBlockId();
    while (taken(fresh)) fresh = newBlockId();
    json.set(n.attrs, "blockId", fresh);
  }
  for (const k of n.content) rename(k, clash, taken);
}
