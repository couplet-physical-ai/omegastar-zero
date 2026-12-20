// Two passes over the new tree's block nodes in pre-order. `plan` records and grants claims in claim order.
// `Build` assembles the result using the rules in `rules.md`.
import * as json from "../json.ts";
import { Node } from "../model.ts";
import * as edited from "./edited.ts";
import { blocks, isBlock, size } from "./index.ts";
import type { Pairing } from "./pair.ts";
import { patch } from "./patch.ts";

/** Sorts in grant order: outermost, most in place, untouched, first in the document. */
interface Claim {
  depth: number;
  misplaced: number;
  edited: boolean;
  ni: number;
  c: number;
}

function cmpClaim(a: Claim, b: Claim): number {
  return (
    a.depth - b.depth ||
    a.misplaced - b.misplaced ||
    Number(a.edited) - Number(b.edited) ||
    a.ni - b.ni ||
    a.c - b.c
  );
}

export class Plan {
  /** New node → current subtree copied in its place. */
  keeps = new Map<number, number>();
  /** New node → current node it continues (takes its id). */
  conts = new Map<number, number>();
  /** Untouched new nodes whose claim lost: their subtrees were not planned. */
  lost = new Set<number>();
  used: boolean[] = [];

  grant(p: Pairing, cl: Claim): void {
    if (this.used[cl.c] !== false) {
      if (!cl.edited) this.lost.add(cl.ni);
      return;
    }
    if (cl.edited) {
      this.used[cl.c] = true;
      this.conts.set(cl.ni, cl.c);
      return;
    }
    const end = p.ix.get(cl.c)?.end ?? cl.c + 1;
    // `used.get_mut(c..end)`: the whole range or nothing.
    if (cl.c <= end && end <= this.used.length) this.used.fill(true, cl.c, end);
    this.keeps.set(cl.ni, cl.c);
  }
}

export function plan(p: Pairing, next: Node): Plan {
  const w = new Walk(p);
  w.node(next, 0, 0);
  w.claims.sort(cmpClaim);
  const out = new Plan();
  out.used = Array.from({ length: p.ix.len() }, () => false);
  for (const cl of w.claims) out.grant(p, cl);
  return out;
}

class Walk {
  count = 0;
  claims: Claim[] = [];

  constructor(private p: Pairing) {}

  node(n: Node, paired: number | undefined, misplaced: number): void {
    const ni = this.count;
    this.count += 1;
    if (paired !== undefined) {
      const c = paired;
      const isEdited = !this.p.ix.untouched(c, n);
      const depth = this.p.ix.get(c)?.depth ?? 0;
      this.claims.push({ depth, misplaced, edited: isEdited, ni, c });
      if (!isEdited) {
        this.count += size(n) - 1;
        return;
      }
    }
    const pairs = this.p.pairs(n, paired);
    const kids = blocks(n);
    const len = Math.min(kids.length, pairs.length);
    for (let k = 0; k < len; k++) {
      this.node(kids[k] as Node, pairs[k], this.p.misplaced(pairs, k, paired));
    }
  }
}

/** Whether a node has a planned place. */
export type Placement = "Unplanned" | "Planned";
export const Placement = {
  Unplanned: "Unplanned",
  Planned: "Planned",
  from(b: boolean): Placement {
    return b ? "Unplanned" : "Planned";
  },
} as const;

/**
 * Assemble the result from granted subtrees copied from the page and continuations that inherit node ids.
 * Other new nodes lose ids held by the page. Below a lost untouched claim, free nodes are assigned first come.
 */
export class Build {
  private count = 0;

  constructor(
    private pairing: Pairing,
    private grants: Plan,
  ) {}

  /** The page's blocks, each with whether it is a current block copied as stored (no repair needed). */
  doc(next: Node): [Node, boolean][] {
    const kept = this.kept(0);
    if (kept !== undefined) return kept.content.map((b) => [b.clone(), true]);
    this.count = 1;
    const pairs = this.pairing.pairs(next, 0);
    let pi = 0;
    return next.content.map((ch): [Node, boolean] => {
      if (isBlock(ch)) return this.node(ch, pairs[pi++], Placement.Planned);
      return [ch.clone(), false];
    });
  }

  private kept(ni: number): Node | undefined {
    const c = this.grants.keeps.get(ni);
    return c === undefined ? undefined : this.pairing.ix.get(c)?.node;
  }

  private node(n: Node, paired: number | undefined, unplanned: Placement): [Node, boolean] {
    const ni = this.count;
    this.count += 1;
    const kept = this.kept(ni);
    if (kept !== undefined) {
      this.count += size(n) - 1;
      return [kept.clone(), true];
    }
    const pairs = this.pairing.pairs(n, paired);
    let pi = 0;
    const own = this.grants.conts.get(ni) ?? this.firstCome(paired, unplanned);
    const patched = own === undefined ? undefined : this.patched(own, n);
    if (patched !== undefined) {
      this.count += size(n) - 1;
      this.claim(patched, own);
      return [patched, false];
    }
    const out = new Node(
      n.type,
      json.clone(n.attrs),
      [],
      n.marks.map((m) => m.clone()),
      n.text,
    );
    const below = unplanned === Placement.Unplanned || this.grants.lost.has(ni);
    out.content = n.content.map((ch) =>
      isBlock(ch) ? this.node(ch, pairs[pi++], Placement.from(below))[0] : ch.clone(),
    );
    const ix = this.pairing.ix;
    const e = own === undefined ? undefined : ix.get(own);
    if (own !== undefined && e !== undefined) edited.settle(out, n, e.node, ix.canon(own));
    this.claim(out, own);
    return [out, false];
  }

  /** The stored subtree with the agent's changes, where the format read it back in another shape. */
  private patched(c: number, n: Node): Node | undefined {
    const ix = this.pairing.ix;
    const e = ix.get(c);
    if (e === undefined || !ix.reshaped(c)) return undefined;
    const canon = ix.canon(c);
    if (canon === undefined) return undefined;
    return patch(e.node, canon, n);
  }

  private firstCome(paired: number | undefined, unplanned: Placement): number | undefined {
    if (paired === undefined || unplanned !== Placement.Unplanned) return undefined;
    if (this.grants.used[paired] !== false) return undefined;
    this.grants.used[paired] = true;
    return paired;
  }

  private claim(n: Node, own: number | undefined): void {
    const ix = this.pairing.ix;
    const id = own === undefined ? undefined : ix.get(own)?.node.blockId();
    if (id !== undefined) {
      json.set(n.attrs, "blockId", id);
      return;
    }
    const mine = n.blockId();
    if (mine !== undefined && ix.id(mine) !== undefined) json.remove(n.attrs, "blockId");
  }
}
