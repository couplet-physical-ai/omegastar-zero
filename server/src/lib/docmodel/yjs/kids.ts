// Normalize each Yjs child at its absolute depth, then fit the parent's content once across all children.
// Leave anything omitted by the read untouched.
import * as Y from "yjs";
import type { Node } from "../model.ts";
import { fitTracked, normalizeNode } from "../repair.ts";
import type { Fate } from "../repair.ts";
import { Budget } from "./budget.ts";
import { isUnreadableBlock } from "./damage.ts";
import { Reader } from "./read.ts";
import type { Owners, RawKid } from "./read.ts";
import type { XmlOut } from "./values.ts";

/** One Yjs child of a block container. */
export class Kid {
  constructor(
    public y: XmlOut,
    public old: Old,
    /** Where the read stood at the child's first child (spent when it has none to read). */
    public inner: Budget,
  ) {}
}

/**
 * - `Keep`: not read (unknown, unreadable, too deep, or left out by the parent's fit): stays exactly where it is.
 * - `Read`: read as `Kids.read[at]`; `inPlace` when it may be updated in place (its tag is the node's type).
 * - `Reshaped`: read, but into a shape the parent's fit made (wrapped): replaced by the new content around it.
 */
export type Old =
  | { readonly kind: "Keep" }
  | { readonly kind: "Read"; readonly at: number; readonly inPlace: boolean }
  | { readonly kind: "Reshaped" };

export const Old = {
  Keep: { kind: "Keep" } as Old,
  Read(at: number, inPlace: boolean): Old {
    return { kind: "Read", at, inPlace };
  },
  Reshaped: { kind: "Reshaped" } as Old,
} as const;

/** A container's children, its content exactly as the reader reads it, and the budget after the read. */
export class Kids {
  constructor(
    public kids: Kid[],
    public read: Node[],
    public end: Budget,
  ) {}

  /** The node child `k` reads as, when it is read as itself. */
  node(k: number): Node | undefined {
    const old = this.kids[k]?.old;
    return old !== undefined && old.kind === "Read" ? this.read[old.at] : undefined;
  }

  /** True when child `k` may be updated in place. */
  inPlace(k: number): boolean {
    const old = this.kids[k]?.old;
    return old !== undefined && old.kind === "Read" && old.inPlace;
  }

  /** True when some child is not read as itself (so the read content may hold fillers). */
  partial(): boolean {
    return this.kids.some((k) => k.old.kind !== "Read");
  }
}

/**
 * Reads `parent`'s Yjs children at `depth`, using `parentKind` for an element or the page fragment.
 * Starts with `start`, the budget reached at this point in the page read.
 */
export function readKids(
  owners: Owners,
  [parent, parentKind]: [Y.XmlFragment, string],
  depth: number,
  start: Budget,
): Kids {
  const reader = new Reader(owners, start);
  const raw = reader.kids(parent, depth);
  const candidates: [Node, number][] = [];
  const shells: [XmlOut, string | undefined, Budget][] = [];
  for (let i = 0; i < raw.length; i++) {
    const [y, kid] = raw[i] as [XmlOut, RawKid];
    const inner = kid.kind === "Element" ? kid.inner.clone() : Budget.spent();
    shells.push([y, elementTag(y), inner]);
    for (const n of normalized(kid, depth)) candidates.push([n, i]);
  }
  const [read, fates] = fitTracked(parentKind, candidates, shells.length, depth);
  const kids: Kid[] = [];
  const n = Math.min(shells.length, fates.length);
  for (let i = 0; i < n; i++) {
    const [y, tag, inner] = shells[i] as [XmlOut, string | undefined, Budget];
    kids.push(new Kid(y, oldOf(fates[i] as Fate, read, tag), inner));
  }
  return new Kids(kids, read, reader.budget.clone());
}

/** What one raw child reads as on its own: nothing for unread or unreadable ones. */
function normalized(kid: RawKid, depth: number): Node[] {
  if (kid.kind === "Element") return isUnreadableBlock(kid.node) ? [] : normalizeNode(kid.node, depth);
  if (kid.kind === "Text") return kid.nodes.flatMap((n) => normalizeNode(n, depth));
  return [];
}

function oldOf(fate: Fate, read: readonly Node[], tag: string | undefined): Old {
  switch (fate.kind) {
    case "Kept": {
      const n = read[fate.index];
      return Old.Read(fate.index, n !== undefined && tag === n.type);
    }
    case "Wrapped":
      return Old.Reshaped;
    case "Lost":
      return Old.Keep;
  }
}

function elementTag(y: XmlOut): string | undefined {
  return y instanceof Y.XmlElement ? y.nodeName : undefined;
}
