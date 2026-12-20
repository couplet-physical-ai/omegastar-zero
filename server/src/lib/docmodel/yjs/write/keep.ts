// Holders: read blocks with content the reader could not read inside, at any depth. A write never removes such
// content: a holder the new document drops, retypes or moves stays in place, reduced to it (README).
import * as Y from "yjs";
import * as json from "../../json.ts";
import { newBlockId } from "../../ids.ts";
import type { Node } from "../../model.ts";
import { schema } from "../../schema.ts";
import { MAX_DEPTH } from "../../limits.ts";
import { Budget } from "../budget.ts";
import { type Kids, readKids } from "../kids.ts";
import { fitsAtLimit, type Owners, Reader } from "../read.ts";
import { hasUnread, updateInline } from "../text.ts";
import { itemKey } from "../values.ts";
import { type Cx, reconcile, textlike } from "../write.ts";
import { elements, storedAttr } from "./deep.ts";
import { Visit } from "./track.ts";

/**
 * Holder information from one write: elements with unread content and ids of holders kept in place.
 * Also tracks inserted elements for an id check at the end.
 */
export class Keeper {
  /** Item key → whether the element holds unread content. */
  private readonly memo = new Map<string, boolean>();
  /** Ids of the holders kept in place (stored and read ids). */
  readonly kept = new Set<string>();
  private insertedEls: Y.XmlElement[] = [];

  static default(): Keeper {
    return new Keeper();
  }

  /** Read ids of every holder among `kids` (the page's top-level children) and below. */
  holderIds(owners: Owners, kids: Kids): Set<string> {
    const out = new Set<string>();
    this.scan(owners, [kids, 2], out);
    return out;
  }

  /** True when child `k` of `kids` (at `depth`) is unread or holds unread content. */
  kid(owners: Owners, kids: Kids, [k, depth]: [number, number]): boolean {
    const kid = kids.kids[k];
    if (kid === undefined) return false;
    if (kid.old.kind === "Keep") return true;
    const y = kid.y;
    return y instanceof Y.XmlElement ? this.element(owners, y, [depth, kid.inner]) : false;
  }

  private element(owners: Owners, el: Y.XmlElement, at: [number, Budget]): boolean {
    const v = this.memo.get(itemKey(el));
    return v !== undefined ? v : this.scanElement(owners, el, at, new Set());
  }

  /** Whether any of `kids` is unread or holds unread content; collects the read ids of the holders among them. */
  private scan(owners: Owners, [kids, depth]: [Kids, number], out: Set<string>): boolean {
    let any = false;
    for (const kid of kids.kids) {
      const y = kid.y;
      let v: boolean;
      if (kid.old.kind === "Keep") v = true;
      else if (y instanceof Y.XmlElement) v = this.scanElement(owners, y, [depth, kid.inner], out);
      else v = false;
      any ||= v;
    }
    return any;
  }

  private scanElement(owners: Owners, el: Y.XmlElement, [depth, inner]: [number, Budget], out: Set<string>): boolean {
    const tag = el.nodeName;
    let held: boolean;
    if (schema().node(tag) === undefined) {
      held = true;
    } else if (depth >= MAX_DEPTH) {
      held = !fitsAtLimit(el);
    } else if (textlike(tag)) {
      held = hasUnread(owners, [el, inner], [tag, depth]);
    } else {
      const kids = readKids(owners, [el, tag], depth + 1, inner);
      held = this.scan(owners, [kids, depth + 1], out);
    }
    this.memo.set(itemKey(el), held);
    if (held) {
      const id = readId(owners, el);
      if (id !== undefined) out.add(id);
    }
    return held;
  }

  inserted(el: Y.XmlElement): void {
    this.insertedEls.push(el);
  }

  /** The elements the write inserted (each with what it holds). */
  takeInserted(): Y.XmlElement[] {
    const out = this.insertedEls;
    this.insertedEls = [];
    return out;
  }

  /**
   * Gives a fresh id to each inserted element with the id of a holder kept in place, such as a moved or retyped
   * copy. This keeps ids unique and preserves the holder's id.
   */
  reissue(held: ReadonlySet<string>): void {
    if (this.kept.size === 0) return;
    const stack = [...this.insertedEls];
    for (;;) {
      const el = stack.pop();
      if (el === undefined) return;
      const stored = json.asStr(storedAttr(el, "blockId"));
      if (stored !== undefined && this.kept.has(stored)) {
        const taken = (id: string): boolean => this.kept.has(id) || held.has(id);
        let fresh = newBlockId();
        while (taken(fresh)) fresh = newBlockId();
        el.setAttribute("blockId", fresh);
      }
      stack.push(...elements(el));
    }
  }
}

/** The element's id as the reader reads it (its stored id when it owns it, else the derived one). */
export function readId(owners: Owners, el: Y.XmlElement): string | undefined {
  if (!schema().hasBlockId(el.nodeName)) return undefined;
  const stored = storedAttr(el, "blockId");
  return new Reader(owners, Budget.spent()).blockId(el, stored);
}

/** Unpaired holders `new` has here (same id and type) but the plain anchors left out: (old child, new index). */
export function displaced(
  cx: Cx,
  kids: Kids,
  [newNodes, pair]: [readonly Node[], readonly (number | undefined)[]],
  depth: number,
): [number, number][] {
  const byId = new Map<string, number>();
  newNodes.forEach((n, j) => {
    const id = n.blockId();
    if (id !== undefined) byId.set(id, j);
  });
  const out: [number, number][] = [];
  for (let k = 0; k < kids.kids.length; k++) {
    if (!(k < pair.length && pair[k] === undefined && kids.inPlace(k))) continue;
    const o = kids.node(k);
    if (o === undefined) continue;
    const oid = o.blockId();
    const j = oid === undefined ? undefined : byId.get(oid);
    if (j === undefined || newNodes[j]?.type !== o.type) continue;
    if (holds(cx, kids, [k, depth])) out.push([k, j]);
  }
  return out;
}

/** True when child `k` of `kids` (at `depth`) is unread or holds unread content. */
export function holds(cx: Cx, kids: Kids, at: [number, number]): boolean {
  return cx.keep.kid(cx.owners, kids, at);
}

/**
 * An unpaired holder not deleted by id stays reduced.
 * A child beyond the deletion depth also stays reduced if its id is not in `cx.deleted`.
 */
export function reduced(
  cx: Cx,
  kids: Kids,
  [pair, tall]: [readonly (number | undefined)[], readonly boolean[]],
  depth: number,
): boolean[] {
  const out: boolean[] = kids.kids.map(() => false);
  kids.kids.forEach((kid, k) => {
    const y = kid.y;
    if (!(y instanceof Y.XmlElement)) return;
    if ((k < pair.length && pair[k] !== undefined) || kid.old.kind === "Keep") return;
    const id = readId(cx.owners, y);
    const byId = id !== undefined && cx.deleted.has(id);
    out[k] = !byId && ((tall[k] ?? false) || holds(cx, kids, [k, depth]));
  });
  return out;
}

/**
 * Reduces holder `el` at `depth` to unread content. Its readable content follows the new document; unread children
 * and nested holders stay. The holder's ids are recorded as kept.
 */
export function reduce(cx: Cx, [el, inner]: [Y.XmlElement, Budget], depth: number): void {
  const stored = json.asStr(storedAttr(el, "blockId"));
  if (stored !== undefined) cx.keep.kept.add(stored);
  const id = readId(cx.owners, el);
  if (id !== undefined) cx.keep.kept.add(id);
  const tag = el.nodeName;
  if (depth >= MAX_DEPTH) return;
  const entered = cx.enter([el, inner, depth], id);
  if (textlike(tag)) {
    cx.changed();
    updateInline(cx.owners, [el, inner], [tag, depth], []);
  } else {
    const kids = readKids(cx.owners, [el, tag], depth + 1, inner);
    reconcile(cx, el, kids, [], depth + 1);
  }
  cx.leave(Visit.from(entered));
}
