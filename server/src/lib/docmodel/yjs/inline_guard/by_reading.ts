// Oracle for `writeYChecked`, which reads `Written` from the page. It checks that the result and Yjs state match.
// Production never calls it; throws `UnreadInline`.
import * as Y from "yjs";
import type { Doc, Node } from "../../model.ts";
import { MAX_DEPTH } from "../../limits.ts";
import type { Budget } from "../budget.ts";
import { type Kids, readKids } from "../kids.ts";
import { type PageRead, readFull } from "../mod.ts";
import { Owners } from "../read.ts";
import { hasUnread } from "../text.ts";
import { itemKey } from "../values.ts";
import { Pre, rootKids, writeYHinted } from "../write.ts";
import { Hints, Marks, type WriteSource, checkWith, index, textlike, transact } from "../inline_guard.ts";
import {
  type AttrReplaced,
  Holds,
  type Kept,
  KeptWhy,
  Shape,
  Written,
  deleted,
  elementId,
  idsInOrder,
  isInline,
  leftOut,
  reducedWhy,
  attrOf,
} from "./written.ts";

/**
 * Oracle for `writeYChecked`: it reads `Written` from the page and checks both the result and Yjs state. Production
 * never calls it. Throws `UnreadInline`.
 */
export function writeYCheckedByReading(frag: Y.XmlFragment, next: Doc, source: WriteSource): Written {
  const marks = Marks.of(source);
  const hints = Hints.of(marks, index(next));
  return transact(frag, () => {
    checkWith(Pre.read(frag), next, marks, hints);
    const before = readFull(frag);
    const reduced = writeYHinted(frag, next, hints);
    return writtenByReading(frag, before, next, reduced);
  });
}

/**
 * What the page holds beyond `next` after the write. `reduced` lists elements it reduced.
 * The pre-write page supplies replaced attr fixes and deleted block ids.
 */
function writtenByReading(frag: Y.XmlFragment, before: PageRead, next: Doc, reduced: ReadonlySet<string>): Written {
  const owners = Owners.scan(frag);
  const kids = rootKids(owners, frag);
  const walk = new Walk(owners, reduced);
  walk.kids(kids, 2, false, []);
  const attrsReplaced = replaced(frag, before.damage.attrFixes);
  const gone = deleted(idsInOrder(before.doc.blocks()), next.root(), walk.kept);
  return new Written(walk.kept, attrsReplaced, gone);
}

/**
 * Blocks still on the page whose fix is absent from the post-write read or whose first reported fix changed.
 * The write replaced their stored value.
 */
function replaced(frag: Y.XmlFragment, fixes: ReadonlyMap<string, string>): AttrReplaced[] {
  if (fixes.size === 0) return [];
  const now = readFull(frag);
  const out: AttrReplaced[] = [];
  const stack: Node[] = now.doc.blocks().toReversed();
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    const id = n.blockId();
    const why = id === undefined ? undefined : fixes.get(id);
    if (id !== undefined && why !== undefined && now.damage.attrFixes.get(id) !== why) {
      out.push({ id, attr: attrOf(why) });
    }
    for (let i = n.content.length - 1; i >= 0; i--) stack.push(n.content[i] as Node);
  }
  return out;
}

class Walk {
  kept: Kept[] = [];

  constructor(
    readonly owners: Owners,
    readonly reduced: ReadonlySet<string>,
  ) {}

  /**
   * Whether children at `depth` are unread or contain unread content.
   * For textblocks, report this only if `need` is true. An enclosing reduced element uses the reason.
   */
  kids(kids: Kids, depth: number, need: boolean, path: number[]): boolean {
    let any = false;
    kids.kids.forEach((kid, k) => {
      path.push(k);
      const y: unknown = kid.y;
      let holds: boolean;
      if (kid.old.kind === "Keep") {
        if (y instanceof Y.XmlElement) this.kept.push(leftOut(this.owners, y, depth, path));
        holds = true;
      } else if (y instanceof Y.XmlElement) {
        holds = this.read(y, kid.inner, depth, need, path);
      } else {
        holds = false;
      }
      any = any || holds;
      path.pop();
    });
    return any;
  }

  /** A read element: kept when the write reduced it (its reason told by what it still holds); walked below. */
  read(el: Y.XmlElement, inner: Budget, depth: number, need: boolean, path: number[]): boolean {
    const tag = el.nodeName;
    let slot: Kept | undefined;
    if (this.reduced.has(itemKey(el))) {
      slot = { id: elementId(this.owners, el, path), why: KeptWhy.UnreadBlock };
      this.kept.push(slot);
    }
    const holds = this.inside(el, tag, inner, depth, need || slot !== undefined, path);
    if (slot !== undefined) slot.why = reducedWhy(Holds.from(holds), Shape.from(textlike(tag)));
    return holds;
  }

  /** Whether `el` at `depth` holds unread content; kept children of a container are recorded. */
  inside(el: Y.XmlElement, tag: string, inner: Budget, depth: number, need: boolean, path: number[]): boolean {
    if (textlike(tag)) return need && hasUnread(this.owners, [el, inner.clone()], [tag, depth]);
    if (depth >= MAX_DEPTH || isInline(tag)) return false;
    const kids = readKids(this.owners, [el, tag], depth + 1, inner.clone());
    return this.kids(kids, depth + 1, need, path);
  }
}
