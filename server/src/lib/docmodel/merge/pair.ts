// A new node continues the current node named by its block id when the format writes that id on the page.
// For formats that cannot write ids, it continues the node at the same position under an aligned parent.
import type { Node } from "../model.ts";
import { type Index, blocks } from "./index.ts";

export class Pairing {
  constructor(public ix: Index) {}

  /** The current node `n` names by a block id the format writes (an unwritten id can only be pasted). */
  private byId(n: Node): number | undefined {
    const id = n.blockId();
    const c = id === undefined ? undefined : this.ix.id(id);
    return c !== undefined && this.ix.visible(c) ? c : undefined;
  }

  /** For each block child of `n` (which continues `paired`), the current node it continues. */
  pairs(n: Node, paired: number | undefined): (number | undefined)[] {
    const slots = paired !== undefined && this.ix.aligned(paired, n) ? this.ix.children(paired) : [];
    return blocks(n).map((ch, k) => this.byId(ch) ?? this.slot(ch, slots[k]));
  }

  /** A node whose id the format writes only continues a node with that id. */
  private slot(ch: Node, slot: number | undefined): number | undefined {
    if (slot === undefined) return undefined;
    const c = slot;
    const e = this.ix.get(c);
    if (e === undefined) return undefined;
    const unwritten = e.node.blockId() === undefined || !this.ix.visible(c);
    return e.node.type === ch.type && unwritten ? c : undefined;
  }

  /**
   * Distance from the `k`-th child's current position to its paired node.
   * It is 2 minus the number of neighbours that continue that node's neighbours.
   * An only child that stays has distance 0; a child under another parent has distance 2.
   */
  misplaced(pairs: readonly (number | undefined)[], k: number, parent: number | undefined): number {
    const c = pairs[k];
    const e = c === undefined ? undefined : this.ix.get(c);
    if (e === undefined) return 2;
    if (e.parent !== parent) return 2;
    if (e.prev === undefined && e.next === undefined) return pairs.length !== 1 ? 1 : 0;
    const at = (i: number | undefined): number | undefined => (i === undefined ? undefined : pairs[i]);
    const before = e.prev !== undefined && e.prev === at(k >= 1 ? k - 1 : undefined);
    const after = e.next !== undefined && e.next === at(k + 1);
    return 2 - (before ? 1 : 0) - (after ? 1 : 0);
  }
}
