// One document as the rebase sees it: its block-id'd nodes in pre-order with parent, children and depth. A node
// whose children all carry ids is a container (merged child by child); any other node is a leaf, taken whole.
import * as json from "../json.ts";
import type { Node } from "../model.ts";
import { nodeEq } from "../model.ts";
import { schema } from "../schema.ts";
import { MAX_DEPTH } from "../limits.ts";
import { marksEq } from "../merge/index.ts";

/** The document root's index. */
export const ROOT = 0;

export class Entry {
  constructor(
    public node: Node,
    /** `""` for the root. */
    public id: string,
    public parent: number | undefined,
    public kids: number[],
    /** Index in the parent's `kids`. */
    public pos: number,
    /** Node depth, the document being 1. */
    public depth: number,
    public leaf: boolean,
  ) {}
}

/** Every child carries a block id: rows, cells and columns do not, so tables and layouts are leaves. */
function isContainer(n: Node): boolean {
  const s = schema();
  return n.content.length > 0 && n.content.every((c) => s.hasBlockId(c.type) && c.blockId() !== undefined);
}

export class Tree {
  nodes: Entry[] = [];
  private byId = new Map<string, number>();
  /** Ids held inside a leaf (cell paragraphs of a table) → that leaf. */
  private innerIds = new Map<string, number>();

  constructor(root: Node) {
    this.add(root, undefined, 0, 1);
  }

  private add(n: Node, parent: number | undefined, pos: number, depth: number): number {
    const i = this.nodes.length;
    const leaf = parent !== undefined && (depth >= MAX_DEPTH || !isContainer(n));
    const id = parent !== undefined ? (n.blockId() ?? "") : "";
    const e = new Entry(n, id, parent, [], pos, depth, leaf);
    this.nodes.push(e);
    if (id !== "" && !this.byId.has(id)) this.byId.set(id, i);
    if (leaf) {
      for (const c of n.content) this.addInner(c, i);
      return i;
    }
    e.kids = n.content.map((c, k) => this.add(c, i, k, depth + 1));
    return i;
  }

  private addInner(n: Node, leaf: number): void {
    const id = n.blockId();
    if (id !== undefined && !this.innerIds.has(id)) this.innerIds.set(id, leaf);
    for (const c of n.content) this.addInner(c, leaf);
  }

  get(i: number): Entry | undefined {
    return this.nodes[i];
  }

  /** The tracked node holding block id `id`. */
  id(id: string): number | undefined {
    return this.byId.get(id);
  }

  /** The leaf holding block id `id` somewhere inside it. */
  inner(id: string): number | undefined {
    return this.innerIds.get(id);
  }

  /** `id` is anywhere in the document. */
  has(id: string): boolean {
    return this.byId.has(id) || this.innerIds.has(id);
  }

  idOf(i: number): string {
    return this.get(i)?.id ?? "";
  }

  parent(i: number): number | undefined {
    return this.get(i)?.parent;
  }

  kids(i: number): readonly number[] {
    return this.get(i)?.kids ?? [];
  }

  /** The id of the sibling just before node `i` (`undefined`: first child). */
  prevId(i: number): string | undefined {
    const e = this.get(i);
    if (e === undefined || e.pos === 0 || e.parent === undefined) return undefined;
    const k = this.kids(e.parent)[e.pos - 1];
    return k === undefined ? undefined : this.idOf(k);
  }

  /** The children's ids of node `i`, in order. */
  kidIds(i: number): string[] {
    return this.kids(i).map((k) => this.idOf(k));
  }
}

/** `a.kid_ids(i).eq(b.kid_ids(j))`. */
export function idsEq(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, k) => x === b[k]);
}

/** The part of a node a side changes as one: kind and attrs for a container, everything for a leaf. */
export function ownEq(a: Entry, b: Entry): boolean {
  if (a.leaf && b.leaf) return nodeEq(a.node, b.node);
  if (!a.leaf && !b.leaf) {
    return a.node.type === b.node.type && json.eq(a.node.attrs, b.node.attrs) && marksEq(a.node.marks, b.node.marks);
  }
  return false;
}
