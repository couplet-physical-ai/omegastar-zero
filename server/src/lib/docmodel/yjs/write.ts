// Document → Yjs with minimal change: blocks matched by blockId keep their Yjs items and are updated in place.
// Content the reader could not read is never deleted, moved or rewritten (crate README).
import * as Y from "yjs";
import * as json from "../json.ts";
import type { Doc, Mark, Node } from "../model.ts";
import { schema } from "../schema.ts";
import { type Budget, settle, size } from "./budget.ts";
import { setAttr } from "./emit.ts";
import { heldIds } from "./held.ts";
import type { Hints } from "./inline_guard.ts";
import { type Kids, readKids } from "./kids.ts";
import { longestIncreasing } from "./lis.ts";
import { Owners } from "./read.ts";
import { updateInlineHinted } from "./text.ts";
import { itemKey } from "./values.ts";
import { heaviest } from "./write/anchors.ts";
import * as deep from "./write/deep.ts";
import * as keep from "./write/keep.ts";
import { Keeper } from "./write/keep.ts";
import * as plan from "./write/plan.ts";
import { type Fixed, Reduced, Track, Visit } from "./write/track.ts";

export { Fixed, Reduced, fixOf } from "./write/track.ts";

/**
 * Makes the fragment hold `doc`, touching only what differs. A block holding content the reader could not read
 * that `doc` drops, retypes or moves stays where it is, reduced to that content.
 */
export function writeY(frag: Y.XmlFragment, doc: Doc): void {
  writeYHinted(frag, doc, undefined);
}

/**
 * `writeY` placing unknown inline elements where the written source had its markers (`writeYChecked`); returns
 * the item keys (`itemKey`) of the elements it reduced (kept in place, not paired with `doc`).
 */
export function writeYHinted(frag: Y.XmlFragment, doc: Doc, hints: Hints | undefined): Set<string> {
  return transact(frag, () => {
    const held = heldIds(frag);
    return writeWith(frag, doc, [[new Set(), held], hints], undefined);
  });
}

/**
 * The page read a write starts from: block-id owners and the page's top-level children (`writeYChecked` reads
 * it once, for its check and its write).
 */
export class Pre {
  constructor(
    public owners: Owners,
    public kids: Kids,
  ) {}

  static read(frag: Y.XmlFragment): Pre {
    const owners = Owners.scan(frag);
    const kids = rootKids(owners, frag);
    return new Pre(owners, kids);
  }
}

/** What a tracked write reduced, inserted or fixed: elements and blocks with changed attrs. */
export class Wrote {
  constructor(
    public reduced: Reduced[] = [],
    public fixed: Fixed[] = [],
    public inserted: Y.XmlElement[] = [],
  ) {}

  static default(): Wrote {
    return new Wrote();
  }
}

/** `writeYHinted` from `pre` (read before the write, nothing written since), noting what it did. */
export function writeYTracked(frag: Y.XmlFragment, doc: Doc, hints: Hints, pre: Pre): Wrote {
  return transact(frag, () => {
    const held = heldIds(frag);
    const deleted = new Set<string>();
    const cx = new Cx(pre.owners, [deleted, held], hints);
    cx.track = new Track(doc.root());
    return run(frag, [doc, pre.kids], cx, undefined).wrote();
  });
}

/**
 * Called with read ids of blocks that hold unread content before writing starts.
 * Throw to stop the write; this runs before any change.
 */
export type Veto = (holders: Set<string>) => void;

/** What a write knows besides the two documents. */
export class Cx {
  owners: Owners;
  /** Read ids of blocks deleted by id (block op `delete`): they go with everything inside, unread content too. */
  deleted: ReadonlySet<string>;
  /** Ids stored on unread elements: a new element never takes one (it gets a fresh id instead). */
  held: Set<string>;
  keep: Keeper;
  /** Where the source put markers for unknown inline elements, per block id. */
  hints: Hints | undefined;
  /** The item keys (`itemKey`) of the elements reduced so far. */
  reduced: Set<string>;
  /** What the write did, for `Written` (`writeYChecked` only). */
  track: Track | undefined;

  constructor(owners: Owners, [deleted, held]: [ReadonlySet<string>, Set<string>], hints: Hints | undefined) {
    this.owners = owners;
    this.deleted = deleted;
    this.held = held;
    this.keep = Keeper.default();
    this.hints = hints;
    this.reduced = new Set();
    this.track = undefined;
  }

  /** Enters an element the write edits (`id`: its read id); true when the tracker must `leave` it. */
  enter(at: [Y.XmlElement, Budget, number], id: string | undefined): boolean {
    return this.track !== undefined && this.track.enter(at, id);
  }

  leave(entered: Visit): void {
    this.track?.leave(entered);
  }

  /** The write is about to edit the fix scope of the innermost block entered. */
  changed(): void {
    this.track?.changed(this.owners);
  }

  /** Notes reduced child `k` of `kids` (at `depth`) with whether it holds unread content, before it is reduced. */
  noteReduced(kids: Kids, [k, depth]: [number, number], el: Y.XmlElement): void {
    if (this.track === undefined) return;
    const holds = keep.holds(this, kids, [k, depth]);
    this.track.reduced.push(new Reduced(el, holds));
  }

  wrote(): Wrote {
    const t = this.track;
    this.track = undefined;
    const [reduced, fixed] = t === undefined ? [[], []] : [t.reduced, t.fixed];
    return new Wrote(reduced, fixed, this.keep.takeInserted());
  }
}

/**
 * `writeY` for block ops. Blocks whose read ids are in `deleted` are removed whole; `held` comes from `heldIds`.
 * When provided, `veto` may throw after identifying blocks that hold unread content.
 */
export function writeYReplacing(
  frag: Y.XmlFragment,
  doc: Doc,
  [deleted, held]: [ReadonlySet<string>, Set<string>],
  veto: Veto | undefined,
): void {
  transact(frag, () => {
    writeWith(frag, doc, [[deleted, held], undefined], veto);
  });
}

function writeWith(
  frag: Y.XmlFragment,
  doc: Doc,
  [[deleted, held], hints]: [[ReadonlySet<string>, Set<string>], Hints | undefined],
  veto: Veto | undefined,
): Set<string> {
  const pre = Pre.read(frag);
  const cx = new Cx(pre.owners, [deleted, held], hints);
  return run(frag, [doc, pre.kids], cx, veto).reduced;
}

/** Writes `doc` over the page's top-level children `kids` (as read before anything is written). */
function run(frag: Y.XmlFragment, [doc, kids]: [Doc, Kids], cx: Cx, veto: Veto | undefined): Cx {
  if (veto !== undefined) veto(cx.keep.holderIds(cx.owners, kids));
  if (kids.partial() && sameList(kids.read, doc.blocks())) return cx;
  reconcile(cx, frag, kids, doc.blocks(), 2);
  cx.keep.reissue(cx.held);
  return cx;
}

/** Runs `f` in a transaction on the fragment's document (joining one the caller has open). */
function transact<T>(frag: Y.XmlFragment, f: () => T): T {
  const doc = frag.doc;
  if (doc === null) throw new Error("the fragment is not in a Yjs document");
  return doc.transact(() => f());
}

/** The page's top-level children, read with the node limit the page read settles on. */
export function rootKids(owners: Owners, frag: Y.XmlFragment): Kids {
  return settle((start: Budget): [Kids, number, number] => {
    const kids = readKids(owners, [frag, "doc"], 2, start);
    return [kids, 1 + size(kids.read), kids.end.used()];
  });
}

/**
 * Brings the children (at `depth`) of `parent` from `kids` to `new`; unpaired holders stay, reduced, and so do
 * children too tall for yrs to delete (`deep`).
 */
export function reconcile(cx: Cx, parent: Y.XmlFragment, kids: Kids, newNodes: readonly Node[], depth: number): void {
  const pair = pairs(cx, kids, newNodes, depth);
  pair.forEach((j, k) => {
    if (j === undefined) return;
    const kid = kids.kids[k];
    const o = kids.node(k);
    const n = newNodes[j];
    if (kid === undefined || o === undefined || n === undefined) return;
    const y = kid.y;
    if (y instanceof Y.XmlElement && kids.inPlace(k)) updateElement(cx, [y, kid.inner], [o, n], depth);
  });
  const tall = deep.tall(kids, pair);
  const reduce = keep.reduced(cx, kids, [pair, tall], depth);
  const n = Math.min(kids.kids.length, reduce.length);
  for (let k = 0; k < n; k++) {
    if (reduce[k] !== true) continue;
    const kid = kids.kids[k];
    const y = kid?.y;
    if (kid === undefined || !(y instanceof Y.XmlElement)) continue;
    cx.reduced.add(itemKey(y));
    cx.noteReduced(kids, [k, depth], y);
    keep.reduce(cx, [y, kid.inner], depth);
  }
  const stay: boolean[] = [];
  for (let i = 0; i < Math.min(reduce.length, tall.length); i++) stay.push(reduce[i] === true || tall[i] === true);
  const p = plan.plan(kids, [pair, stay], newNodes);
  cx.track?.deleting(cx.owners, kids, [p.deleted(), depth]);
  plan.execute(cx, parent, p);
}

/**
 * Pair old children with new nodes. Equal nodes anchor the longest in-order run, prioritizing holders when needed.
 * Within each gap, pair by block id or pair the next id-less node of the same kind.
 */
function pairs(cx: Cx, kids: Kids, newNodes: readonly Node[], depth: number): (number | undefined)[] {
  const exact = exactPairs(kids, newNodes);
  const pair = fillGaps(kids, newNodes, longestIncreasing(exact));
  const displaced = keep.displaced(cx, kids, [newNodes, pair], depth);
  if (displaced.length === 0) return pair;
  const anchors = heaviest(cx, kids, [exact, displaced], depth);
  return fillGaps(kids, newNodes, anchors);
}

function fillGaps(
  kids: Kids,
  newNodes: readonly Node[],
  anchors: readonly (readonly [number, number])[],
): (number | undefined)[] {
  const pair: (number | undefined)[] = kids.kids.map(() => undefined);
  let from: [number, number] = [0, 0];
  const all: (readonly [number, number])[] = [...anchors, [kids.kids.length, newNodes.length]];
  for (const [i, j] of all) {
    for (const [a, b] of longestIncreasing(gapPairs(kids, [from[0], i], newNodes, [from[1], j]))) {
      if (a < pair.length) pair[a] = b;
    }
    if (i < pair.length) pair[i] = j;
    from = [i + 1, j + 1];
  }
  return pair;
}

/** Pairs (old i, new j) that read the same and whose blockIds agree, in old order. */
function exactPairs(kids: Kids, newNodes: readonly Node[]): [number, number][] {
  const byId = new Map<string, number>();
  newNodes.forEach((n, j) => {
    const id = n.blockId();
    if (id !== undefined) byId.set(id, j);
  });
  const out: [number, number][] = [];
  let cursor = 0;
  for (let i = 0; i < kids.kids.length; i++) {
    const o = kids.node(i);
    if (o === undefined) continue;
    const id = o.blockId();
    let j: number | undefined;
    if (id !== undefined) {
      j = byId.get(id);
    } else {
      for (let x = cursor; x < newNodes.length; x++) {
        if (sameRead(o, newNodes[x] as Node)) {
          j = x;
          break;
        }
      }
    }
    if (j === undefined) continue;
    const n = newNodes[j];
    if (n !== undefined && sameRead(o, n)) {
      out.push([i, j]);
      cursor = j + 1;
    }
  }
  return out;
}

/** In-place candidates inside one gap: same blockId and kind, or (id-less) the next node of the same kind. */
function gapPairs(
  kids: Kids,
  [a, b]: [number, number],
  newNodes: readonly Node[],
  [c, d]: [number, number],
): [number, number][] {
  const byId = new Map<string, number>();
  if (c <= d && d <= newNodes.length) {
    for (let j = c; j < d; j++) {
      const id = (newNodes[j] as Node).blockId();
      if (id !== undefined) byId.set(id, j);
    }
  }
  const out: [number, number][] = [];
  let nextFree = c;
  for (let k = a; k < b; k++) {
    if (!kids.inPlace(k)) continue;
    const o = kids.node(k);
    if (o === undefined) continue;
    const id = o.blockId();
    let j: number | undefined;
    if (id !== undefined) {
      const hit = byId.get(id);
      j = hit !== undefined && newNodes[hit]?.type === o.type ? hit : undefined;
    } else if (nextFree <= d && d <= newNodes.length) {
      for (let x = nextFree; x < d; x++) {
        const n = newNodes[x] as Node;
        if (n.blockId() === undefined && n.type === o.type) {
          j = x;
          break;
        }
      }
    }
    if (j !== undefined) {
      out.push([k, j]);
      nextFree = Math.max(nextFree, j + 1);
    }
  }
  out.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  return out;
}

/**
 * Update an element at `depth` from `old` to `new` of the same kind.
 * Apply changed attrs, then read children from `inner`, the budget state at the first child.
 * This preserves `readY`'s stopping point.
 */
function updateElement(cx: Cx, [el, inner]: [Y.XmlElement, Budget], [old, nw]: [Node, Node], depth: number): void {
  if (sameRead(old, nw)) return;
  const entered = cx.enter([el, inner, depth], old.blockId());
  const set = json.entries(nw.attrs).filter(([k, v]) => !json.eq(json.get(old.attrs, k), v));
  if (set.length > 0) cx.changed();
  for (const [k, v] of set) setAttr(el, k, v);
  if (!sameList(old.content, nw.content)) updateContent(cx, [el, inner], nw, depth);
  cx.leave(Visit.from(entered));
}

/** Brings the children of `el` (a `new.type` at `depth`, read from `inner`) to `new`'s content. */
function updateContent(cx: Cx, [el, inner]: [Y.XmlElement, Budget], nw: Node, depth: number): void {
  if (textlike(nw.type)) {
    cx.changed();
    const id = nw.blockId();
    const hint = cx.hints !== undefined && id !== undefined ? cx.hints.get(id) : undefined;
    updateInlineHinted(cx.owners, [el, inner], [nw.type, depth], [nw.content, hint]);
    return;
  }
  const kids = readKids(cx.owners, [el, nw.type], depth + 1, inner);
  reconcile(cx, el, kids, nw.content, depth + 1);
}

/** A node type whose children are inline content (or code text): edited run by run, never as blocks. */
export function textlike(kind: string): boolean {
  const s = schema();
  const found = s.node(kind);
  return found !== undefined && (found[1].inlineContent(s) || found[1].code);
}

/**
 * `old` (as read from Yjs) reads as `new`. A node the reader created (a filler, with no blockId) matches
 * whatever id the read document gave it.
 */
function sameRead(old: Node, nw: Node): boolean {
  return (
    old.type === nw.type &&
    old.text === nw.text &&
    marksEq(old.marks, nw.marks) &&
    sameAttrs(old, nw) &&
    sameList(old.content, nw.content)
  );
}

function marksEq(a: readonly Mark[], b: readonly Mark[]): boolean {
  return a.length === b.length && a.every((m, i) => m.eq(b[i] as Mark));
}

function sameList(old: readonly Node[], nw: readonly Node[]): boolean {
  return old.length === nw.length && old.every((a, i) => sameRead(a, nw[i] as Node));
}

function sameAttrs(old: Node, nw: Node): boolean {
  const stored = json.get(old.attrs, "blockId");
  if (stored !== undefined && !json.isNull(stored)) return json.eq(old.attrs, nw.attrs);
  return (
    otherAttrs(old) === otherAttrs(nw) &&
    json.entries(old.attrs).every(([k, v]) => k === "blockId" || json.eq(json.get(nw.attrs, k), v))
  );
}

/** How many attributes `n` has besides `blockId`. */
function otherAttrs(n: Node): number {
  return json.keys(n.attrs).filter((k) => k !== "blockId").length;
}
