// Whole-page writes preserve content the server cannot read or delete. The reply names that content so the writer
// knows the page holds more than it sent.
import * as Y from "yjs";
import { IdFiller, isBlockId } from "../../ids.ts";
import type { JsonObject } from "../../json.ts";
import * as json from "../../json.ts";
import { type Doc, Node } from "../../model.ts";
import { schema } from "../../schema.ts";
import { MAX_DEPTH, MAX_NODES } from "../../limits.ts";
import { Budget } from "../budget.ts";
import { UnknownElement, pathHandle } from "../damage.ts";
import { type Owners, Reader } from "../read.ts";
import { outToJson, xmlElements } from "../values.ts";
import { type Pre, type Reduced, type Wrote, fixOf } from "../write.ts";
import { type Left, textlike } from "../inline_guard.ts";
import { Places } from "./places.ts";

/**
 * What `writeYChecked` leaves on the page beyond the document: unread blocks and elements, plus attrs the write
 * replaced with their read values. Both lists follow document order.
 */
export class Written {
  kept: Kept[];
  attrsReplaced: AttrReplaced[];
  /**
   * Block ids read before the write that no page element holds afterward, in document order. Their anchored
   * comment threads and mentions are deleted too, so the reply can report this.
   */
  deleted: string[];

  constructor(kept: Kept[] = [], attrsReplaced: AttrReplaced[] = [], gone: string[] = []) {
    this.kept = kept;
    this.attrsReplaced = attrsReplaced;
    this.deleted = gone;
  }

  static default(): Written {
    return new Written();
  }

  /** Rust's derived `PartialEq`. */
  eq(other: Written): boolean {
    return (
      same(this.kept, other.kept, (x, y) => x.id === y.id && x.why === y.why) &&
      same(this.attrsReplaced, other.attrsReplaced, (x, y) => x.id === y.id && x.attr === y.attr) &&
      same(this.deleted, other.deleted, (x, y) => x === y)
    );
  }

  clone(): Written {
    return new Written(
      this.kept.map((k) => ({ ...k })),
      this.attrsReplaced.map((a) => ({ ...a })),
      [...this.deleted],
    );
  }

  toJSON(): JsonObject {
    return {
      kept: this.kept.map((k) => ({ id: k.id, why: k.why })),
      attrs_replaced: this.attrsReplaced.map((a) => ({ id: a.id, attr: a.attr })),
      deleted: [...this.deleted],
    };
  }
}

function same<T>(a: readonly T[], b: readonly T[], f: (x: T, y: T) => boolean): boolean {
  return a.length === b.length && a.every((x, i) => f(x, b[i] as T));
}

/**
 * A block whose `attr` failed its rule on read (`Damage.attrFixes`) and whose stored value the write replaced.
 * This happens when the block is recreated or the attr is set. Serde field names match.
 */
export interface AttrReplaced {
  id: string;
  attr: string;
}

/** One kept element: its block id (else its `Damage` handle, `<tag>@<path>`; an unknown one's stored id first). */
export interface Kept {
  id: string;
  why: KeptWhy;
}

/** Why an element stayed although the written document does not contain it (serde names). */
export type KeptWhy = "unread_inline" | "unread_block" | "unknown" | "too_deep";
export const KeptWhy = {
  /** A block the document dropped, retyped or moved that holds inline content the server cannot read. */
  UnreadInline: "unread_inline",
  /** A block the server cannot read (or past the page limits), or a dropped one holding blocks it cannot read. */
  UnreadBlock: "unread_block",
  /** An element of a node type this version does not know. */
  Unknown: "unknown",
  /** A block nested deeper than the read goes, or holding more levels than the server deletes. */
  TooDeep: "too_deep",
} as const satisfies Record<string, KeptWhy>;

/**
 * Computes `Written` from the write. Records left-out and reduced elements at any depth, changed fixes on fixed
 * blocks, and read ids held by neither `next` nor kept elements.
 */
export function ofWrite(pre: Pre, left: readonly Left[], wrote: Wrote, next: Doc): Written {
  const places = new Places();
  const k = keptOf(pre.owners, left, wrote.reduced, places);
  const attrsReplaced = replaced(pre.owners, wrote, places);
  const gone = deleted(readIds(pre.kids.read), next.root(), k);
  return new Written(k, attrsReplaced, gone);
}

/** Lexicographic order of two Yjs paths (`Vec<usize>::cmp`). */
function cmpPath(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/**
 * Left-out and reduced elements in document order. This includes elements inside a holder left out after the write;
 * they remain on the page and are not deleted.
 */
function keptOf(owners: Owners, left: readonly Left[], reduced: readonly Reduced[], places: Places): Kept[] {
  const out: [number[], Kept][] = [];
  for (const [el, depth] of left) {
    const path = places.path(el);
    out.push([path, leftOut(owners, el, depth, path)]);
  }
  for (const r of reduced) {
    const path = places.path(r.el);
    const why = reducedWhy(Holds.from(r.holds), Shape.from(textlike(r.el.nodeName)));
    out.push([[...path], { id: elementId(owners, r.el, path), why }]);
  }
  out.sort((a, b) => cmpPath(a[0], b[0]));
  return out.map(([, k]) => k);
}

/**
 * Blocks whose first attr fix differs from the pre-write read, in document order.
 * Only write edits in the fix scope and recreated blocks are checked.
 */
function replaced(owners: Owners, wrote: Wrote, places: Places): AttrReplaced[] {
  const found = recreated(wrote);
  const out: [number[], AttrReplaced][] = [];
  for (const f of wrote.fixed) {
    let el: Y.XmlElement;
    let inner: Budget;
    if (f.at !== undefined) {
      [el, inner] = f.at;
    } else {
      const fresh = found.get(f.id);
      if (fresh === undefined) continue;
      el = fresh;
      inner = Budget.page(MAX_NODES - 1);
    }
    const path = places.path(el);
    if (fixOf(owners, [el, inner.clone(), path.length + 1], f.id) !== f.why) {
      out.push([path, { id: f.id, attr: attrOf(f.why) }]);
    }
  }
  out.sort((a, b) => cmpPath(a[0], b[0]));
  return out.map(([, a]) => a);
}

/** The attr a fix reason names ("attr `<name>` reset"). */
export function attrOf(why: string): string {
  return why.split("`")[1] ?? why;
}

/** Inserted elements with the stored id of a deleted fixed block, indexed by that id. */
function recreated(wrote: Wrote): Map<string, Y.XmlElement> {
  const wanted = new Set<string>();
  for (const f of wrote.fixed) if (f.at === undefined) wanted.add(f.id);
  const out = new Map<string, Y.XmlElement>();
  const stack: Y.XmlElement[] = wanted.size === 0 ? [] : [...wrote.inserted];
  for (let el = stack.pop(); el !== undefined; el = stack.pop()) {
    const id = storedId(el);
    if (id !== undefined && wanted.has(id) && !out.has(id)) out.set(id, el);
    for (const c of xmlElements(el)) stack.push(c);
  }
  return out;
}

/** The element's stored `blockId` as JSON, when it reads as one. */
function storedValue(el: Y.XmlElement): json.Json | undefined {
  const v: unknown = el.getAttribute("blockId");
  return v === undefined ? undefined : outToJson(v);
}

/** The element's stored `blockId` when it is a string. */
function storedId(el: Y.XmlElement): string | undefined {
  return json.asStr(storedValue(el));
}

/** A child the read left out (unknown, unreadable, too deep, past the limits, or dropped by the fit), at `depth`. */
export function leftOut(owners: Owners, el: Y.XmlElement, depth: number, path: readonly number[]): Kept {
  const tag = el.nodeName;
  if (schema().node(tag) === undefined) {
    const stored = storedId(el);
    return { id: UnknownElement.new(tag, stored, [...path], undefined).handle, why: KeptWhy.Unknown };
  }
  const deep = depth >= MAX_DEPTH && !isInline(tag);
  return { id: elementId(owners, el, path), why: deep ? KeptWhy.TooDeep : KeptWhy.UnreadBlock };
}

/** The element's read id (its stored id when it owns it), else its handle `<tag>@<path>`. */
export function elementId(owners: Owners, el: Y.XmlElement, path: readonly number[]): string {
  if (!schema().hasBlockId(el.nodeName)) return pathHandle(el.nodeName, [...path]);
  return new Reader(owners, Budget.spent()).blockId(el, storedValue(el));
}

/** Whether an element is a textblock. */
export type Shape = "Textblock" | "Block";
export const Shape = {
  Textblock: "Textblock",
  Block: "Block",
  from(b: boolean): Shape {
    return b ? "Textblock" : "Block";
  },
} as const;

/** What a reduced element holds. */
export type Holds = "Unread" | "Nothing";
export const Holds = {
  Unread: "Unread",
  Nothing: "Nothing",
  from(b: boolean): Holds {
    return b ? "Unread" : "Nothing";
  },
} as const;

/** A reduced element holding unread content keeps it; one holding none stayed only because it is too tall to delete. */
export function reducedWhy(holds: Holds, textblock: Shape): KeptWhy {
  if (holds === "Nothing") return KeptWhy.TooDeep;
  return textblock === "Textblock" ? KeptWhy.UnreadInline : KeptWhy.UnreadBlock;
}

export function isInline(tag: string): boolean {
  return schema().node(tag)?.[1].inline === true;
}

/** Block ids in `before` (document order) that neither `next` nor the kept elements hold. */
export function deleted(before: string[], next: Node, kept: readonly Kept[]): string[] {
  const stay = new Set<string>(kept.map((k) => k.id));
  const stack: Node[] = [next];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    const id = n.blockId();
    if (id !== undefined) stay.add(id);
    for (const c of n.content) stack.push(c);
  }
  return before.filter((id) => !stay.has(id));
}

/** The block ids of `nodes` and their descendants, in document order. */
export function idsInOrder(nodes: readonly Node[]): string[] {
  const out: string[] = [];
  const stack: Node[] = nodes.toReversed();
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    const id = n.blockId();
    if (id !== undefined) out.push(id);
    for (let i = n.content.length - 1; i >= 0; i--) stack.push(n.content[i] as Node);
  }
  return out;
}

/**
 * Block ids from the page read (`read`), in top-level content order. Use `readFull` id filling: repair-created nodes
 * get derived ids, and repeated ids get fresh ones.
 */
function readIds(read: readonly Node[]): string[] {
  if (allIdsSet(read)) return idsInOrder(read);
  const doc = Node.element(
    "doc",
    {},
    read.map((n) => n.clone()),
  );
  const filler = IdFiller.default();
  filler.deterministic = true;
  filler.fill(schema(), doc);
  return idsInOrder(doc.content);
}

/** True when every node whose type carries an id has a valid one, none repeated (filling changes nothing). */
function allIdsSet(read: readonly Node[]): boolean {
  const seen = new Set<string>();
  const stack: Node[] = [...read];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    const id = n.blockId();
    let own = false;
    if (id !== undefined && isBlockId(id) && !seen.has(id)) {
      seen.add(id);
      own = true;
    }
    if (schema().hasBlockId(n.type) && !own) return false;
    for (const c of n.content) stack.push(c);
  }
  return true;
}
