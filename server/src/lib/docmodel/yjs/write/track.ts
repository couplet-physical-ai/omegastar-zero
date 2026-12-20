// Tracks changes made by `writeYChecked`: reduced elements and each block's first attr fix before the write.
// A fix is tracked if its scope was edited or if a deleted block's id was written again.
import * as Y from "yjs";
import * as json from "../../json.ts";
import type { JsonObject } from "../../json.ts";
import { Node } from "../../model.ts";
import { NewIds, repairCounted } from "../../repair.ts";
import { schema } from "../../schema.ts";
import { MAX_DEPTH } from "../../limits.ts";
import type { Budget } from "../budget.ts";
import type { Kid, Kids } from "../kids.ts";
import { type Owners, Reader } from "../read.ts";
import { attributes, itemKey, outToJson, type XmlOut } from "../values.ts";
import { readId } from "./keep.ts";

/** An element the write reduced, and whether it holds unread content (else it stayed for being tall). */
export class Reduced {
  constructor(
    public el: Y.XmlElement,
    public holds: boolean,
  ) {}
}

/**
 * A block whose first attribute fix (`Damage.attrFixes`, `why`) may change during the write.
 * `at` holds its element, child-read budget, and depth. It is undefined if deleted, even if the block may be recreated.
 */
export class Fixed {
  constructor(
    public id: string,
    public why: string,
    public at: [Y.XmlElement, Budget, number] | undefined,
  ) {}
}

class Scope {
  constructor(
    readonly el: Y.XmlElement,
    readonly id: string,
    readonly inner: Budget,
    readonly depth: number,
  ) {}
}

/** Whether the matching `enter` entered a block. */
export type Visit = "Entered" | "Skipped";
export const Visit = {
  Entered: "Entered",
  Skipped: "Skipped",
  /** `From<bool>`: `true` is `Entered`. */
  from(b: boolean): Visit {
    return b ? "Entered" : "Skipped";
  },
} as const;

/** The tracker a write carries in `Cx`. */
export class Track {
  reduced: Reduced[] = [];
  fixed: Fixed[] = [];
  /** Block ids held by the written document. A deleted block with one of these ids may be recreated. */
  private readonly nextIds: Set<string>;
  /** Blocks with ids the write is updating or reducing, innermost last: whose fix scope an edit falls in. */
  private readonly scope: Scope[] = [];
  /** Blocks whose fix before the write is noted (once, before the first edit in their scope), by item key. */
  private readonly seen = new Set<string>();

  constructor(next: Node) {
    const nextIds = new Set<string>();
    const stack: Node[] = [next];
    for (;;) {
      const n = stack.pop();
      if (n === undefined) break;
      const id = n.blockId();
      if (id !== undefined) nextIds.add(id);
      stack.push(...n.content);
    }
    this.nextIds = nextIds;
  }

  /** Enters an element the write edits (read id `id`); true when it is a block with an id (`leave` pops it). */
  enter([el, inner, depth]: [Y.XmlElement, Budget, number], id: string | undefined): boolean {
    if (id === undefined || !schema().hasBlockId(el.nodeName)) return false;
    this.scope.push(new Scope(el, id, inner, depth));
    return true;
  }

  leave(entered: Visit): void {
    if (entered === Visit.Entered) this.scope.pop();
  }

  /** The write is about to edit the fix scope of the innermost block entered: notes its fix as it stands (once). */
  changed(owners: Owners): void {
    const s = this.scope[this.scope.length - 1];
    if (s === undefined) return;
    const key = itemKey(s.el);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    const why = fixOf(owners, [s.el, s.inner, s.depth], s.id);
    if (why !== undefined) this.fixed.push(new Fixed(s.id, why, [s.el, s.inner, s.depth]));
  }

  /**
   * Called before deleting children of `kids` marked `gone`, at `depth`.
   * An id-less child is in the enclosing block's fix scope. A child with a written id may be recreated.
   */
  deleting(owners: Owners, kids: Kids, [gone, depth]: [readonly boolean[], number]): void {
    let scoped = false;
    kids.kids.forEach((kid, k) => {
      if (!(gone[k] ?? false)) return;
      scoped ||= !carriesId(kid.y);
      const n = kids.node(k);
      if (n === undefined || this.holdsNextId(n)) this.recreated(owners, kid, depth);
    });
    if (scoped) this.changed(owners);
  }

  private holdsNextId(n: Node): boolean {
    const stack: Node[] = [n];
    for (;;) {
      const x = stack.pop();
      if (x === undefined) return false;
      const id = x.blockId();
      if (id !== undefined && this.nextIds.has(id)) return true;
      stack.push(...x.content);
    }
  }

  /** Notes the fixes of the blocks in a deleted child whose ids the written document holds. */
  private recreated(owners: Owners, kid: Kid, depth: number): void {
    const y = kid.y;
    if (!(y instanceof Y.XmlElement)) return;
    const id = carriesId(y) ? readId(owners, y) : undefined;
    const fixes = fixesIn(owners, [y, kid.inner, depth], id);
    for (const [fid, why] of json.sortedMapEntries(fixes)) {
      if (this.nextIds.has(fid)) this.fixed.push(new Fixed(fid, why, undefined));
    }
  }
}

function carriesId(y: XmlOut): boolean {
  return y instanceof Y.XmlElement && schema().hasBlockId(y.nodeName);
}

/**
 * Returns the first attribute fix reported for block `id`.
 * Reads and repairs `el` at `depth`, with its children from `inner`, as a page read does.
 */
export function fixOf(owners: Owners, at: [Y.XmlElement, Budget, number], id: string): string | undefined {
  return fixesIn(owners, at, id).get(id);
}

/** Block id → first attr fix of `el` and the blocks in it (`id`: its read id when its type carries one). */
function fixesIn(
  owners: Owners,
  [el, inner, depth]: [Y.XmlElement, Budget, number],
  id: string | undefined,
): Map<string, string> {
  const attrs: JsonObject = {};
  for (const [k, v] of attributes(el)) {
    if (k === "ychange") continue;
    const j = outToJson(v);
    if (j !== undefined) json.set(attrs, k, j);
  }
  if (id !== undefined) json.set(attrs, "blockId", id);
  const content = depth >= MAX_DEPTH ? [] : new Reader(owners, inner).children(el, depth + 1);
  return repairCounted(Node.element(el.nodeName, attrs, content), NewIds.Deterministic)[1].byBlock;
}
