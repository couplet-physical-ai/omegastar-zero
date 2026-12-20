// Index block-level page nodes in pre-order. Store each node's canonical round-trip form, depth, subtree end and id,
// so pairing takes O(1).
import * as json from "../json.ts";
import type { Mark, Node } from "../model.ts";
import { schema } from "../schema.ts";

export class Entry {
  constructor(
    public node: Node,
    /** The node as the format reads it back, while the round trip kept the tree shape down to here. */
    public canon: Node | undefined,
    /** How many children the canon has (also for the page itself when only its blocks were read back). */
    public canonLen: number | undefined,
    public depth: number,
    /** One past the last index of the subtree. */
    public end: number,
    public parent: number | undefined,
    /** The block-level siblings before and after. */
    public prev: number | undefined,
    public next: number | undefined,
  ) {}
}

/** Block-level nodes are paired and kept; inline content is compared as part of its textblock. */
export function isBlock(n: Node): boolean {
  if (n.type === "text") return false;
  const s = schema().node(n.type);
  return s !== undefined && !s[1].inline;
}

/** The block-level children of `n`. */
export function blocks(n: Node): Node[] {
  return n.content.filter((c) => isBlock(c));
}

/** Block-level nodes in `n`'s subtree, `n` included. */
export function size(n: Node): number {
  let total = 1;
  for (const c of n.content) if (isBlock(c)) total += size(c);
  return total;
}

export class Index {
  private nodes: Entry[] = [];
  private byId = new Map<string, number>();

  /** `canon` is the whole page read back through the format. */
  constructor(root?: Node, canon?: Node) {
    if (root !== undefined) this.add(root, canon, undefined);
  }

  /** `reads[i]` is the page's `i`-th block read back on its own (`undefined`: it did not read back as one block). */
  static withBlocks(root: Node, reads: readonly (Node | undefined)[]): Index {
    const ix = new Index();
    ix.addKids(root, undefined, reads.length, undefined, (j) => reads[j]);
    return ix;
  }

  /** Children read back in place pair by position; when the round trip changed their count, by block id. */
  private add(n: Node, canon: Node | undefined, parent: number | undefined): void {
    const kids = canon !== undefined && canon.content.length === n.content.length ? canon.content : undefined;
    const byId = new Map<string, Node>();
    if (canon !== undefined && kids === undefined) {
      for (const c of canon.content) {
        const id = c.blockId();
        if (id !== undefined) byId.set(id, c);
      }
    }
    const moved = (j: number): Node | undefined => {
      const id = n.content[j]?.blockId();
      return id === undefined ? undefined : byId.get(id);
    };
    this.addKids(n, canon, canon?.content.length, parent, (j) => (kids === undefined ? moved(j) : kids[j]));
  }

  private addKids(
    n: Node,
    canon: Node | undefined,
    canonLen: number | undefined,
    parent: number | undefined,
    kid: (j: number) => Node | undefined,
  ): void {
    const i = this.nodes.length;
    const p = parent === undefined ? undefined : this.get(parent);
    const depth = p === undefined ? 0 : p.depth + 1;
    this.nodes.push(new Entry(n, canon, canonLen, depth, i + 1, parent, undefined, undefined));
    const id = n.blockId();
    if (id !== undefined && !this.byId.has(id)) this.byId.set(id, i);
    let prev: number | undefined;
    for (let j = 0; j < n.content.length; j++) {
      const c = n.content[j] as Node;
      if (!isBlock(c)) continue;
      const at = this.nodes.length;
      this.add(c, kid(j), i);
      this.link(prev, at);
      prev = at;
    }
    const e = this.nodes[i];
    if (e !== undefined) e.end = this.nodes.length;
  }

  private link(prev: number | undefined, at: number): void {
    const p = prev === undefined ? undefined : this.nodes[prev];
    if (p !== undefined) p.next = at;
    const e = this.nodes[at];
    if (e !== undefined) e.prev = prev;
  }

  len(): number {
    return this.nodes.length;
  }

  get(i: number): Entry | undefined {
    return this.nodes[i];
  }

  /** Node `i` as the format reads it back, while the round trip kept the tree shape down to it. */
  canon(i: number): Node | undefined {
    return this.get(i)?.canon;
  }

  /** The round trip changed how many children node `i` has: its children cannot pair by position. */
  reshaped(i: number): boolean {
    const e = this.get(i);
    return e !== undefined && e.canonLen !== undefined && e.canonLen !== e.node.content.length;
  }

  /** The node holding block id `id`. */
  id(id: string): number | undefined {
    return this.byId.get(id);
  }

  /** The indices of node `i`'s block-level children. */
  children(i: number): number[] {
    const out: number[] = [];
    const e = this.get(i);
    if (e === undefined) return out;
    const end = e.end;
    let j = i + 1;
    while (j < end) {
      out.push(j);
      j = this.get(j)?.end ?? end;
    }
    return out;
  }

  /** The node's id is written in the format (its canon carries it), so a new node may name it. */
  visible(i: number): boolean {
    const e = this.get(i);
    if (e === undefined) return false;
    const id = e.node.blockId();
    return id !== undefined && e.canon?.blockId() === id;
  }

  /** `n` (paired with node `i`) has `i`'s kind and as many children as `i` and its canon: children pair by position. */
  aligned(i: number, n: Node): boolean {
    const e = this.get(i);
    if (e === undefined) return false;
    const len = e.node.content.length;
    return e.node.type === n.type && n.content.length === len && e.canonLen === len;
  }

  /** The format reads `n` back as node `i`, either identically or with equal content. */
  untouched(i: number, n: Node): boolean {
    const k = this.get(i)?.canon;
    return k !== undefined && (k === n || sameContent(k, n));
  }
}

/** `[Mark] == [Mark]`. */
export function marksEq(a: readonly Mark[], b: readonly Mark[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!(a[i] as Mark).eq(b[i] as Mark)) return false;
  return true;
}

/** Equal ignoring block ids (formats that cannot carry some ids read fresh ones). */
function sameContent(a: Node, b: Node): boolean {
  if (
    a.type !== b.type ||
    a.text !== b.text ||
    !marksEq(a.marks, b.marks) ||
    !attrsEqual(a, b) ||
    a.content.length !== b.content.length
  ) {
    return false;
  }
  for (let i = 0; i < a.content.length; i++) {
    if (!sameContent(a.content[i] as Node, b.content[i] as Node)) return false;
  }
  return true;
}

/** How many attributes `n` has besides `blockId`. */
function attrLen(n: Node): number {
  return json.size(n.attrs) - (json.has(n.attrs, "blockId") ? 1 : 0);
}

export function attrsEqual(a: Node, b: Node): boolean {
  if (attrLen(a) !== attrLen(b)) return false;
  for (const [k, v] of Object.entries(a.attrs)) {
    if (k === "blockId") continue;
    const w = json.get(b.attrs, k);
    if (w === undefined || !json.eq(w, v)) return false;
  }
  return true;
}
