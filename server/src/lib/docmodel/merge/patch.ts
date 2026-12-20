// A format may read a paired subtree back in a different shape, such as lists deeper than its reader supports.
// If the agent keeps that shape and changes only attrs and inline content on id-bearing nodes,
// the stored subtree receives those changes.
import type { Node } from "../model.ts";
import { nodeEq } from "../model.ts";
import { MAX_DEPTH } from "../limits.ts";
import { attrs, textlike } from "./edited.ts";
import { attrsEqual, isBlock } from "./index.ts";
import * as inline from "./inline.ts";

/**
 * Applies changes from `canon` (the read-back) to `new` on `stored`.
 * Returns `undefined` unless `new` has `canon`'s shape and every changed node's id matches a node in `stored`
 * with the same content class.
 */
export function patch(stored: Node, canon: Node, next: Node): Node | undefined {
  const changes: Changes = new Map();
  if (!changed(canon, next, changes, 0)) return undefined;
  const out = stored.clone();
  const left = { n: changes.size };
  if (!apply(out, changes, left, 0)) return undefined;
  return left.n === 0 ? out : undefined;
}

type Changes = Map<string, [Node, Node]>;

/** Records each node of `k` whose own attrs or inline content `n` changed; `false` when the shapes differ. */
function changed(k: Node, n: Node, out: Changes, depth: number): boolean {
  const sameNode = k.type === n.type && k.blockId() === n.blockId() && depth <= MAX_DEPTH;
  const kb = blocks(k);
  const nb = blocks(n);
  if (!sameNode || kb.length !== nb.length) return false;
  const ki = k.content.filter((c) => !isBlock(c));
  const ni = n.content.filter((c) => !isBlock(c));
  const inlineSame = ki.length === ni.length && ki.every((c, i) => nodeEq(c, ni[i] as Node));
  if (!inlineSame || !attrsEqual(k, n)) {
    const id = k.blockId();
    if (id === undefined) return false;
    out.set(id, [k, n]);
  }
  for (let i = 0; i < kb.length; i++) {
    if (!changed(kb[i] as Node, nb[i] as Node, out, depth + 1)) return false;
  }
  return true;
}

function blocks(n: Node): Node[] {
  return n.content.filter((c) => isBlock(c));
}

/** Applies the changes to the nodes of `n` holding their ids; `left` counts the ones not found yet. */
function apply(n: Node, changes: Changes, left: { n: number }, depth: number): boolean {
  if (depth > MAX_DEPTH) return true;
  const id = n.blockId();
  const hit = id === undefined ? undefined : changes.get(id);
  if (hit !== undefined) {
    const [k, next] = hit;
    if (textlike(n.type) !== textlike(k.type)) return false;
    n.attrs = attrs(n.attrs, k.attrs, next.attrs);
    if (textlike(n.type)) n.content = inline.merge(n.content, k.content, next.content);
    left.n = Math.max(0, left.n - 1);
  }
  for (const c of n.content) {
    if (isBlock(c) && !apply(c, changes, left, depth + 1)) return false;
  }
  return true;
}
