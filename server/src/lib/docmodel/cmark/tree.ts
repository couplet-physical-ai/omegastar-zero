// Design from pulldown-cmark 0.13.6 (MIT), a Vec-based tree container.
//
// Nodes here use parallel columns: `child`, `next`, `start` and `end` are typed arrays that grow by doubling.
// Shared bodies use ids from `item.ts`; uncommon bodies are stored in a side map by node index.
// Tree indices start at 1. Missing indices are `undefined` in the API and 0 in the columns.
// Use getter/setter pairs for node fields, such as `child(ix)` / `setChild(ix, v)` and `start(ix)` / `setStart(ix, v)`.
// The same applies to `next`, `end` and `body`.
import { ok as assert } from "node:assert";
import type { Item, ItemBody } from "./item.ts";
import { IB, sharedBody, sharedId } from "./item.ts";

export type TreeIndex = number;

/** The node columns of a tree. */
interface Columns {
  child: Int32Array;
  next: Int32Array;
  start: Uint32Array;
  end: Uint32Array;
  kind: Uint16Array;
}

/**
 * The columns of the last finished tree, for the next tree to reuse instead of allocating its own (the read parses
 * every document twice). Held weakly: the collector may take them back whenever no tree uses them.
 */
let spare: WeakRef<Columns> | undefined;

function newColumns(c: number): Columns {
  return {
    child: new Int32Array(c),
    next: new Int32Array(c),
    start: new Uint32Array(c),
    end: new Uint32Array(c),
    kind: new Uint16Array(c),
  };
}

/** The spare columns when they hold at least `c` nodes, else new ones. */
function takeColumns(c: number): Columns {
  const cols = spare?.deref();
  if (cols !== undefined && cols.child.length >= c) {
    spare = undefined;
    return cols;
  }
  return newColumns(c);
}

const EMPTY_COLUMNS: Columns = newColumns(0);

/** `ArrayBuffer.prototype.transfer` (ES2024): moves the contents into a buffer of a new size, freeing the old one. */
interface Transferable {
  transfer(newByteLength: number): ArrayBuffer;
}

/** `a` with room for `n` elements; `a` itself is detached (its memory is reused or freed right away). */
function growI32(a: Int32Array, n: number): Int32Array {
  return new Int32Array((a.buffer as unknown as Transferable).transfer(n * 4));
}

function growU32(a: Uint32Array, n: number): Uint32Array {
  return new Uint32Array((a.buffer as unknown as Transferable).transfer(n * 4));
}

function growU16(a: Uint16Array, n: number): Uint16Array {
  return new Uint16Array((a.buffer as unknown as Transferable).transfer(n * 2));
}

export class Tree {
  /** Index 0 holds a dummy node, so every real index is non-zero; 0 in `child`/`next` is `None`. */
  private childA: Int32Array;
  private nextA: Int32Array;
  private startA: Uint32Array;
  private endA: Uint32Array;
  /** Shared-body id of each node; 0: the body is in `side`. */
  private kindA: Uint16Array;
  private side: Map<TreeIndex, ItemBody>;
  /** The number of nodes, the dummy included (`nodes.len()`). */
  private len: number;
  /** Indices of nodes on the path to the current node. */
  spine: TreeIndex[];
  current: TreeIndex | undefined;

  private constructor(cap: number) {
    const cols = takeColumns(Math.max(16, cap + 1));
    this.childA = cols.child;
    this.nextA = cols.next;
    this.startA = cols.start;
    this.endA = cols.end;
    this.kindA = cols.kind;
    // index 0: the dummy node, `Item::default()` (body `Root`)
    this.childA[0] = 0;
    this.nextA[0] = 0;
    this.startA[0] = 0;
    this.endA[0] = 0;
    this.kindA[0] = sharedId(IB.Root);
    this.side = new Map();
    this.len = 1;
    this.spine = [];
    this.current = undefined;
  }

  /** `Tree::<Item>::with_capacity`: room for `cap` nodes before the columns grow. */
  static withCapacity(cap: number): Tree {
    return new Tree(cap);
  }

  /** The number of nodes, the dummy at index 0 included. */
  nodeCount(): number {
    return this.len;
  }

  child(ix: TreeIndex): TreeIndex | undefined {
    const c = this.childA[ix] as number;
    return c === 0 ? undefined : c;
  }

  setChild(ix: TreeIndex, v: TreeIndex | undefined): void {
    this.childA[ix] = v ?? 0;
  }

  next(ix: TreeIndex): TreeIndex | undefined {
    const n = this.nextA[ix] as number;
    return n === 0 ? undefined : n;
  }

  setNext(ix: TreeIndex, v: TreeIndex | undefined): void {
    this.nextA[ix] = v ?? 0;
  }

  start(ix: TreeIndex): number {
    return this.startA[ix] as number;
  }

  setStart(ix: TreeIndex, v: number): void {
    this.startA[ix] = v;
  }

  end(ix: TreeIndex): number {
    return this.endA[ix] as number;
  }

  setEnd(ix: TreeIndex, v: number): void {
    this.endA[ix] = v;
  }

  body(ix: TreeIndex): ItemBody {
    const k = this.kindA[ix] as number;
    return k !== 0 ? sharedBody(k) : (this.side.get(ix) as ItemBody);
  }

  setBody(ix: TreeIndex, b: ItemBody): void {
    const k = sharedId(b);
    if (k === 0) {
      this.side.set(ix, b);
    } else if (this.kindA[ix] === 0) {
      this.side.delete(ix);
    }
    this.kindA[ix] = k;
  }

  /** Returns a new `Item` object for the node at `ix`. */
  item(ix: TreeIndex): Item {
    return { start: this.startA[ix] as number, end: this.endA[ix] as number, body: this.body(ix) };
  }

  cur(): TreeIndex | undefined {
    return this.current;
  }

  append(item: Item): TreeIndex {
    return this.appendItem(item.start, item.end, item.body);
  }

  /** `append(Item { start, end, body })` without the item object. */
  appendItem(start: number, end: number, body: ItemBody): TreeIndex {
    const ix = this.createNodeItem(start, end, body);
    const cur = this.current;
    if (cur !== undefined) {
      this.nextA[cur] = ix;
    } else if (this.spine.length > 0) {
      this.childA[this.spine[this.spine.length - 1] as TreeIndex] = ix;
    }
    this.current = ix;
    return ix;
  }

  createNode(item: Item): TreeIndex {
    return this.createNodeItem(item.start, item.end, item.body);
  }

  /** `create_node(Item { start, end, body })` without the item object. */
  createNodeItem(start: number, end: number, body: ItemBody): TreeIndex {
    const ix = this.len;
    if (ix === this.childA.length) this.grow();
    this.childA[ix] = 0;
    this.nextA[ix] = 0;
    this.startA[ix] = start;
    this.endA[ix] = end;
    const k = sharedId(body);
    this.kindA[ix] = k;
    if (k === 0) this.side.set(ix, body);
    this.len = ix + 1;
    return ix;
  }

  /**
   * Transfers the columns for reuse after parsing completes. The tree retains its spine and current node, but no nodes.
   */
  release(): void {
    const cols: Columns = {
      child: this.childA,
      next: this.nextA,
      start: this.startA,
      end: this.endA,
      kind: this.kindA,
    };
    if (cols.child.length === 0) return;
    const kept = spare?.deref();
    if (kept === undefined || kept.child.length < cols.child.length) spare = new WeakRef(cols);
    this.childA = EMPTY_COLUMNS.child;
    this.nextA = EMPTY_COLUMNS.next;
    this.startA = EMPTY_COLUMNS.start;
    this.endA = EMPTY_COLUMNS.end;
    this.kindA = EMPTY_COLUMNS.kind;
    this.side.clear();
    this.len = 0;
  }

  private grow(): void {
    const cap = Math.max(16, this.childA.length * 2);
    this.childA = growI32(this.childA, cap);
    this.nextA = growI32(this.nextA, cap);
    this.startA = growU32(this.startA, cap);
    this.endA = growU32(this.endA, cap);
    this.kindA = growU16(this.kindA, cap);
  }

  push(): TreeIndex {
    const curIx = this.current;
    assert(curIx !== undefined);
    this.spine.push(curIx);
    this.current = this.child(curIx);
    return curIx;
  }

  pop(): TreeIndex | undefined {
    const ix = this.spine.pop();
    if (ix === undefined) return undefined;
    this.current = ix;
    return ix;
  }

  removeNode(): TreeIndex | undefined {
    const ix = this.spine.pop();
    if (ix === undefined) return undefined;
    this.current = ix;
    if (this.len === 0) return undefined;
    this.len -= 1;
    this.side.delete(this.len);
    this.childA[ix] = 0;
    return ix;
  }

  peekUp(): TreeIndex | undefined {
    return this.spine.length > 0 ? this.spine[this.spine.length - 1] : undefined;
  }

  peekGrandparent(): TreeIndex | undefined {
    return this.spine.length >= 2 ? this.spine[this.spine.length - 2] : undefined;
  }

  isEmpty(): boolean {
    return this.len <= 1;
  }

  spineLen(): number {
    return this.spine.length;
  }

  reset(): void {
    this.current = this.isEmpty() ? undefined : 1;
    this.spine.length = 0;
  }

  /** `walk_spine()`: the spine from the root down (iterate it backwards for `.rev()`). */
  walkSpine(): readonly TreeIndex[] {
    return this.spine;
  }

  nextSibling(curIx: TreeIndex): TreeIndex | undefined {
    this.current = this.next(curIx);
    return this.current;
  }

  truncateToParent(childIx: TreeIndex): void {
    const next = this.nextA[childIx] as number;
    this.nextA[childIx] = 0;
    const cur = this.current;
    if (cur !== undefined) {
      this.nextA[cur] = next;
    } else if (this.spine.length > 0) {
      this.childA[this.spine[this.spine.length - 1] as TreeIndex] = next;
    }
    if (next !== 0) this.current = next;
  }
}

/** `impl Tree<Item> { fn truncate_siblings }`. */
export function truncateSiblings(tree: Tree, endByteIx: number): void {
  const parentIx = tree.peekUp();
  assert(parentIx !== undefined);
  let nextChildIx = tree.child(parentIx);
  let prevChildIx: TreeIndex | undefined = undefined;

  // drop or truncate children based on its range
  while (nextChildIx !== undefined) {
    const childIx: TreeIndex = nextChildIx;
    const childEnd = tree.end(childIx);
    if (childEnd < endByteIx) {
      // preserve this node, and go to the next
      prevChildIx = childIx;
      nextChildIx = tree.next(childIx);
      continue;
    } else if (childEnd === endByteIx) {
      // this will be the last node
      tree.setNext(childIx, undefined);
      // focus to the new last child (this node)
      tree.current = childIx;
    } else if (tree.start(childIx) === endByteIx) {
      // check whether the previous character is a backslash
      const body = tree.body(childIx);
      const isPreviousCharBackslashEscape = body.t === "Text" ? body.backslashEscaped : false;
      if (isPreviousCharBackslashEscape) {
        // rescue the backslash as a plain text content
        const lastByteIx = endByteIx - 1;
        tree.setStart(childIx, lastByteIx);
        tree.setEnd(childIx, endByteIx);
        tree.current = childIx;
      } else if (prevChildIx !== undefined) {
        // the node will become empty. drop the node
        // a preceding sibling exists
        tree.setNext(prevChildIx, undefined);
        tree.current = prevChildIx;
      } else {
        // no preceding siblings. remove the node from the parent
        tree.setChild(parentIx, undefined);
        tree.current = undefined;
      }
    } else {
      // truncate the node
      tree.setEnd(childIx, endByteIx);
      tree.setNext(childIx, undefined);
      // focus to the new last child
      tree.current = childIx;
    }
    break;
  }
}

/** A growable vector of 32-bit integers (a `Vec<usize>` of small values, compact in memory). */
export class IntVec {
  private a: Int32Array;
  length = 0;

  constructor(cap = 16) {
    this.a = new Int32Array(Math.max(4, cap));
  }

  get(i: number): number {
    return this.a[i] as number;
  }

  set(i: number, v: number): void {
    this.a[i] = v;
  }

  push(v: number): void {
    if (this.length === this.a.length) this.a = growI32(this.a, this.a.length * 2);
    this.a[this.length] = v;
    this.length += 1;
  }

  /** The last value, removed (`undefined` when empty). */
  pop(): number | undefined {
    if (this.length === 0) return undefined;
    this.length -= 1;
    return this.a[this.length] as number;
  }

  truncate(len: number): void {
    if (len < this.length) this.length = len;
  }

  /** Empties the vector; a big buffer is let go instead of being kept for the next use. */
  clear(): void {
    this.length = 0;
    if (this.a.length > 1024) this.a = new Int32Array(16);
  }
}
