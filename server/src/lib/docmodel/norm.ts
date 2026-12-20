// Canonical form shared by strict validation and lenient repair: mark order, merged text, embed providers.
import * as json from "./json.ts";
import { Node, type Mark } from "./model.ts";
import type { Schema } from "./schema.ts";
import * as urls from "./urls.ts";

const RANK_UNKNOWN = Number.MAX_SAFE_INTEGER;

function rank(s: Schema, m: Mark): number {
  return s.mark(m.type)?.[0] ?? RANK_UNKNOWN;
}

/**
 * Sorts marks by schema rank (`ProseMirror` order) in place; throws an `Error` (Rust's `Err(String)` as its message)
 * on duplicates and on mutually exclusive marks.
 */
export function sortMarks(s: Schema, marks: Mark[]): void {
  marks.sort((a, b) => rank(s, a) - rank(s, b));
  for (let i = 0; i < marks.length; i++) {
    const a = marks[i] as Mark;
    for (let j = i + 1; j < marks.length; j++) {
      const b = marks[j] as Mark;
      if (excludes(s, a, b)) {
        throw new Error(`marks \`${a.type}\` and \`${b.type}\` cannot be combined`);
      }
    }
  }
}

function excludes(s: Schema, a: Mark, b: Mark): boolean {
  const sa = s.mark(a.type);
  const sb = s.mark(b.type);
  if (sa === undefined || sb === undefined) return false;
  const [ai, aspec] = sa;
  const [bi, bspec] = sb;
  return aspec.excludes.includes(bi) || bspec.excludes.includes(ai);
}

/** Drops marks that would conflict with an earlier (higher-ranked) mark; keeps the first of each. */
export function dedupeMarks(s: Schema, marks: Mark[]): Mark[] {
  const sorted = marks.toSorted((a, b) => rank(s, a) - rank(s, b));
  const out: Mark[] = [];
  for (const m of sorted) {
    if (!out.some((o) => excludes(s, o, m))) out.push(m);
  }
  return out;
}

function marksEq(a: readonly Mark[], b: readonly Mark[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!(a[i] as Mark).eq(b[i] as Mark)) return false;
  return true;
}

/**
 * Joins adjacent text nodes with identical marks and drops empty ones, like ProseMirror's `Fragment.fromArray`.
 * This mirrors Rust's consuming behavior: input nodes stay unchanged, and merged nodes are fresh copies.
 */
export function mergeText(nodes: Node[]): Node[] {
  const out: Node[] = [];
  /** `out[last]` is a copy this call made, so appending to it is safe. */
  let lastIsCopy = false;
  for (const n of nodes) {
    if (n.isText() && (n.text === undefined || n.text === "")) continue;
    const prev = out[out.length - 1];
    if (prev !== undefined && prev.isText() && n.isText() && marksEq(prev.marks, n.marks)) {
      const add = n.text ?? "";
      if (lastIsCopy) {
        prev.text = (prev.text ?? "") + add;
      } else {
        out[out.length - 1] = new Node(prev.type, prev.attrs, prev.content, prev.marks, (prev.text ?? "") + add);
        lastIsCopy = true;
      }
      continue;
    }
    out.push(n);
    lastIsCopy = false;
  }
  return out;
}

/**
 * Compacts `nodes` in place instead of allocating an output array; the caller owns and discards the input.
 * Merged nodes are fresh copies, as in `mergeText`. Returns `nodes`.
 */
export function mergeTextOwned(nodes: Node[]): Node[] {
  let w = 0;
  let lastIsCopy = false;
  for (let r = 0; r < nodes.length; r++) {
    const n = nodes[r] as Node;
    const text = n.type === "text";
    if (text && (n.text === undefined || n.text === "")) continue;
    const prev = w > 0 ? (nodes[w - 1] as Node) : undefined;
    if (text && prev !== undefined && prev.type === "text" && marksEq(prev.marks, n.marks)) {
      const add = n.text ?? "";
      if (lastIsCopy) {
        prev.text = (prev.text ?? "") + add;
      } else {
        nodes[w - 1] = new Node(prev.type, prev.attrs, prev.content, prev.marks, (prev.text ?? "") + add);
        lastIsCopy = true;
      }
      continue;
    }
    nodes[w] = n;
    w += 1;
    lastIsCopy = false;
  }
  nodes.length = w;
  return nodes;
}

/** Node-level consistency: an embed's provider follows its URL host; a foreign host loses the URL. */
export function fixup(node: Node): void {
  if (node.type !== "embed") return;
  const url = node.attrStr("url");
  const provider = url === undefined ? undefined : urls.embedProvider(url);
  if (provider !== undefined) {
    json.set(node.attrs, "provider", provider);
  } else {
    json.set(node.attrs, "url", null);
  }
}

/** Applies `fixup` to a whole tree. */
export function fixupTree(node: Node): void {
  fixup(node);
  for (const c of node.content) fixupTree(c);
}
