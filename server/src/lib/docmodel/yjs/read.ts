// Yjs → document, the y-prosemirror way: element name = node type, attributes = attrs, text formatting = marks.
import * as Y from "yjs";
import { derivedBlockId, isBlockId } from "../ids.ts";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import { Node } from "../model.ts";
import type { Standins } from "../render/standin.ts";
import { utf8Len } from "../rs.ts";
import { schema } from "../schema.ts";
import { MAX_DEPTH } from "../limits.ts";
import { Budget, Inside, cutShort, ownText } from "./budget.ts";
import { Damage } from "./damage.ts";
import {
  Ctx,
  Cut,
  CutAt,
  readerCutShortOut,
  readerCutStandin,
  readerIsRead,
  readerLeave,
  readerUnknownStandin,
} from "./read/cut.ts";
import {
  readerFinish,
  readerHold,
  readerLossy,
  readerNoteUnreadable,
  readerTooDeep,
  readerUnknown,
} from "./read/report.ts";
import type { XmlOut } from "./values.ts";
import { attributes, getAttribute, itemBlockId, itemId, marksOf, outToJson, sameId, textDiff, xmlChildren } from "./values.ts";

/** Which element owns each stored block id: the first valid occurrence in document order. */
export class Owners {
  /** Rust tuple field `0`: block id → the Yjs item id of the element that owns it. */
  readonly ids: Map<string, Y.ID>;

  constructor(ids: Map<string, Y.ID> = new Map()) {
    this.ids = ids;
  }

  static default(): Owners {
    return new Owners();
  }

  static scan(root: Y.XmlFragment): Owners {
    const o = new Owners();
    o.prescan(root, 2);
    return o;
  }

  private prescan(parent: Y.XmlFragment, depth: number): void {
    if (depth > MAX_DEPTH) return;
    for (const child of xmlChildren(parent)) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (schema().hasBlockId(child.nodeName)) {
        const id = outToJson(getAttribute(child, "blockId"));
        if (typeof id === "string" && isBlockId(id) && !this.ids.has(id)) this.ids.set(id, itemId(child));
      }
      this.prescan(child, depth + 1);
    }
  }
}

/**
 * One Yjs child as read: an element's raw node (with the budget its children start from, `inner`), a text run's
 * nodes, or nothing (not read).
 */
export type RawKid =
  | { readonly kind: "Element"; readonly node: Node; readonly inner: Budget }
  | { readonly kind: "Text"; readonly nodes: Node[] }
  | { readonly kind: "Skip" };

export const RawKid = {
  Element(node: Node, inner: Budget): RawKid {
    return { kind: "Element", node, inner };
  },
  Text(nodes: Node[]): RawKid {
    return { kind: "Text", nodes };
  },
  Skip: { kind: "Skip" } as RawKid,
} as const;

export function isInline(tag: string): boolean {
  return schema().node(tag)?.[1].inline === true;
}

/** A block read at `MAX_DEPTH`, exactly what `validate` accepts there: no content, and its type allows none. */
export function fitsAtLimit(el: Y.XmlElement): boolean {
  const bare = xmlChildren(el).every((c) => c instanceof Y.XmlText && c.length === 0);
  if (!bare) return false;
  const found = schema().node(el.nodeName);
  if (found === undefined) return false;
  const content = found[1].content;
  return content === undefined || content.allowsEmpty();
}

/**
 * Reads Yjs XML into raw nodes. A block uses its stored id when it owns one, otherwise an id derived from its Yjs
 * item id, so repeated reads are stable. Most fields are module-internal. Cut and report helpers implement the other
 * methods.
 */
export class Reader {
  readonly owners: Owners;
  /** Derived id → the id the block actually reads (for blocks whose stored id differs from the derived one). */
  aliases = new Map<string, string>();
  damage = new Damage();
  /** Ids of the enclosing blocks, innermost last: where inline damage is recorded. */
  stack: string[] = [];
  /** Yjs child indices of the element being read, from the fragment down. */
  path: number[] = [];
  /** The page budget, spent in read order; once cut, nothing more is read. */
  budget: Budget;
  /** What the children being read sit in (in code a hard break reads as text). */
  ctx: Ctx = Ctx.PAGE;
  /** What the budget left out (`finish` reports the first child, like a block too deep). */
  cut = new Cut();
  /** Render reads (`render`): stand-ins go where an unknown element or the cut is. */
  render: Standins | undefined = undefined;

  /** A reader starting from (a copy of) `budget`. */
  constructor(owners: Owners, budget: Budget) {
    this.owners = owners;
    this.budget = budget.clone();
  }

  /** The same reader, putting stand-ins for markers when `render` is set. */
  rendering(render: Standins | undefined): this {
    this.render = render;
    return this;
  }

  /** The children of `parent` (at `depth`) as one node list: what the document holds. */
  children(parent: Y.XmlFragment, depth: number): Node[] {
    const out: Node[] = [];
    for (const [, kid] of this.kids(parent, depth)) {
      if (kid.kind === "Element") out.push(kid.node);
      else if (kid.kind === "Text") for (const n of kid.nodes) out.push(n);
    }
    return out;
  }

  /**
   * Each Yjs child of `parent` (at `depth`) with what it reads as. Not read: a block at `MAX_DEPTH` holding
   * content (validate refuses it), an unknown element, text directly in the page, and everything past the budget.
   */
  kids(parent: Y.XmlFragment, depth: number): [XmlOut, RawKid][] {
    const out: [XmlOut, RawKid][] = [];
    const children = xmlChildren(parent);
    for (let i = 0; i < children.length; i++) {
      const child = children[i] as XmlOut;
      const was = this.budget.cut;
      let kid = was ? RawKid.Skip : this.kid(child, i, depth);
      if (this.budget.cut && kid.kind === "Skip") {
        this.leave(child, i, CutAt.from(was));
        kid = this.cutStandin(depth) ?? kid;
      }
      out.push([child, kid]);
    }
    return out;
  }

  private kid(child: XmlOut, i: number, depth: number): RawKid {
    if (child instanceof Y.XmlElement) {
      const tag = child.nodeName;
      if (schema().node(tag) !== undefined) {
        if (depth >= MAX_DEPTH && !isInline(tag) && !(depth === MAX_DEPTH && fitsAtLimit(child))) {
          this.tooDeep(child);
          return RawKid.Skip;
        }
        this.path.push(i);
        const kid = this.element(child, depth);
        this.path.pop();
        return kid;
      }
      this.unknown(child, i);
      return this.unknownStandin(depth);
    }
    if (child instanceof Y.XmlText && depth > 2) return this.text(child);
    return RawKid.Skip;
  }

  /** A known element, when it fits the budget; one the budget cuts through is left out whole when `cutShort`. */
  private element(el: Y.XmlElement, depth: number): RawKid {
    const kind = el.nodeName;
    const attrs = this.attrs(el);
    if (!this.budget.take(1, ownText(kind, attrs, Inside.from(this.ctx.code), depth))) return RawKid.Skip;
    const inner = this.budget.clone();
    const id = schema().hasBlockId(kind) ? this.blockId(el, json.get(attrs, "blockId")) : undefined;
    if (id !== undefined) json.set(attrs, "blockId", id);
    this.noteUnreadable(kind, attrs, id);
    const content = this.content(el, kind, id, depth);
    if (this.budget.cut && cutShort(kind, content.filter((n) => this.isRead(n)))) {
      this.cutShortOut(id);
      return RawKid.Skip;
    }
    return RawKid.Element(new Node(kind, attrs, content, [], undefined), inner);
  }

  private attrs(el: Y.XmlElement): JsonObject {
    const attrs: JsonObject = {};
    for (const [k, v] of attributes(el)) {
      if (k === "ychange") continue;
      const j = outToJson(v);
      if (j !== undefined) json.set(attrs, k, j);
    }
    return attrs;
  }

  /** The element's children (none at `MAX_DEPTH`), read with its id as the enclosing block. */
  private content(el: Y.XmlElement, kind: string, id: string | undefined, depth: number): Node[] {
    if (depth >= MAX_DEPTH) return [];
    const pushed = id !== undefined;
    if (pushed) this.stack.push(id);
    const ctx = this.ctx;
    this.ctx = Ctx.of(kind);
    const content = this.children(el, depth + 1);
    this.ctx = ctx;
    if (pushed) this.stack.pop();
    return content;
  }

  /** The element's id: its stored id when it owns it, else a free id derived from its item id. */
  blockId(el: Y.XmlElement, current: Json | undefined): string {
    const me = itemId(el);
    const s = json.asStr(current);
    const owned = s !== undefined && sameId(this.owners.ids.get(s), me) ? s : undefined;
    const derived = itemBlockId(el);
    const id = owned ?? this.freeDerived(me, derived);
    if (id !== derived) this.aliases.set(derived, id);
    return id;
  }

  private freeDerived(me: Y.ID, first: string): string {
    let id = first;
    let salt = 0n;
    while (this.owners.ids.has(id)) {
      salt += 1n;
      const mixed = BigInt.asUintN(64, BigInt(me.client) ^ BigInt.asUintN(64, salt * 0x9e37_79b9_7f4a_7c15n));
      id = derivedBlockId(mixed, me.clock);
    }
    return id;
  }

  /** A text run, read whole when it fits the budget (one node per formatted piece). */
  private text(t: Y.XmlText): RawKid {
    const out: Node[] = [];
    let bytes = 0;
    for (const d of textDiff(t)) {
      if (typeof d.insert !== "string") continue;
      bytes += utf8Len(d.insert);
      const marks = d.attributes === undefined ? [] : marksOf(d.attributes);
      out.push(Node.text(d.insert, marks));
    }
    return this.budget.take(out.length, bytes) ? RawKid.Text(out) : RawKid.Skip;
  }

  /** Notes Yjs child `i` as left out by the budget when the cut came in it (`Here`) or nothing better is noted. */
  leave(child: XmlOut, i: number, was: CutAt): void {
    readerLeave(this, child, i, was);
  }

  /** A block (`id`, if it has one) the cut ran through and left out whole: a stand-in inside goes with it. */
  cutShortOut(id: string | undefined): void {
    readerCutShortOut(this, id);
  }

  /** Render reads: the stand-in of the unknown element just reported. */
  unknownStandin(depth: number): RawKid {
    return readerUnknownStandin(this, depth);
  }

  /** Render reads: the cut's stand-in, once, where the read stopped and a block fits. */
  cutStandin(depth: number): RawKid | undefined {
    return readerCutStandin(this, depth);
  }

  /** False for a stand-in: whether a container the cut ran through is kept ignores them. */
  isRead(n: Node): boolean {
    return readerIsRead(this, n);
  }

  /** Reports what the budget left out first, then settles every holder (see `readerFinish`). */
  finish(): void {
    readerFinish(this);
  }

  hold(handle: string): void {
    readerHold(this, handle);
  }

  /** A block nested at or below `MAX_DEPTH`: left out, reported under its id (or its enclosing block's). */
  tooDeep(el: Y.XmlElement): void {
    readerTooDeep(this, el);
  }

  /** An element of a node type this schema does not know: skipped (as the editor does), and reported. */
  unknown(el: Y.XmlElement, index: number): void {
    readerUnknown(this, el, index);
  }

  /** A block that cannot be read is recorded under its own id; an inline atom under its enclosing block. */
  noteUnreadable(kind: string, attrs: JsonObject, id: string | undefined): void {
    readerNoteUnreadable(this, kind, attrs, id);
  }

  lossy(reason: string): void {
    readerLossy(this, reason);
  }
}
