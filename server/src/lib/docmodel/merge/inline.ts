// In edited textblocks, preserve stored inline nodes outside the window changed between `canon` and `new`.
// This works when `canon` keeps the stored text and atom order; marks and attrs may differ.
import type { Mark, Node } from "../model.ts";
import { nodeEq } from "../model.ts";
import { charCount } from "../rs.ts";
import { marksEq } from "./index.ts";

/** One character (code point) with its marks, or one inline atom. */
type Unit = { ch: string; marks: Mark[]; atom?: undefined } | { ch?: undefined; atom: Node };

function text(n: Node): string | undefined {
  return n.isText() ? n.text : undefined;
}

/** The units of one inline node. */
function nodeUnits(n: Node, out: Unit[]): void {
  const t = text(n);
  if (t === undefined) {
    out.push({ atom: n });
    return;
  }
  for (const ch of t) out.push({ ch, marks: n.marks });
}

/** How many units one inline node has. */
function nodeLen(n: Node): number {
  const t = text(n);
  return t === undefined ? 1 : charCount(t);
}

function units(content: readonly Node[]): Unit[] {
  const out: Unit[] = [];
  for (const n of content) nodeUnits(n, out);
  return out;
}

/** Same character or atom type: what a lossy format keeps (it may move marks and change atom attrs). */
function alike(a: Unit, b: Unit): boolean {
  if (a.atom === undefined && b.atom === undefined) return a.ch === b.ch;
  if (a.atom !== undefined && b.atom !== undefined) return a.atom.type === b.atom.type;
  return false;
}

/** Exactly equal, marks and attrs included (two reads through one format). */
function same(a: Unit, b: Unit): boolean {
  if (a.atom === undefined && b.atom === undefined) return a.ch === b.ch && marksEq(a.marks, b.marks);
  if (a.atom !== undefined && b.atom !== undefined) return nodeEq(a.atom, b.atom);
  return false;
}

/**
 * Applies `new` to `stored` using differences from `canon`.
 * If `canon` changed text or atom order, returns `new` because positions cannot be mapped.
 */
export function merge(stored: readonly Node[], canon: readonly Node[], next: readonly Node[]): Node[] {
  const uc = units(canon);
  const un = units(next);
  const lc = uc.length;
  const ln = un.length;
  let prefix = 0;
  while (prefix < lc && prefix < ln && same(uc[prefix] as Unit, un[prefix] as Unit)) prefix++;
  if (prefix === lc && prefix === ln) return stored.map((n) => n.clone());
  const us = units(stored);
  let alikeAll = us.length === lc;
  for (let i = 0; alikeAll && i < lc; i++) alikeAll = alike(us[i] as Unit, uc[i] as Unit);
  if (!alikeAll) return next.map((n) => n.clone());
  const room = Math.min(lc, ln) - prefix;
  let suffix = 0;
  while (suffix < room && same(uc[lc - 1 - suffix] as Unit, un[ln - 1 - suffix] as Unit)) suffix++;
  const out = slice(stored, 0, prefix);
  join(out, slice(next, prefix, ln - suffix));
  join(out, slice(stored, lc - suffix, lc));
  return out;
}

/** The nodes of `content` between units `from` and `to`: whole nodes as they are, text cut at the ends. */
function slice(content: readonly Node[], from: number, to: number): Node[] {
  const out: Node[] = [];
  let at = 0;
  for (const n of content) {
    const len = nodeLen(n);
    const a = Math.max(from, at);
    const b = Math.min(to, at + len);
    if (a < b && a === at && b === at + len) {
      out.push(n.clone());
    } else if (a < b) {
      const cut = n.clone();
      const t = text(n);
      cut.text = t === undefined ? undefined : Array.from(t).slice(a - at, b - at).join("");
      out.push(cut);
    }
    at += len;
  }
  return out;
}

/** Appends `more`, joining the text nodes that meet with equal marks (one Yjs run either way). */
function join(out: Node[], more: Node[]): void {
  const first = more[0];
  const last = out[out.length - 1];
  if (first !== undefined) {
    if (last !== undefined && last.isText() && first.isText() && marksEq(last.marks, first.marks)) {
      last.text = (last.text ?? "") + (first.text ?? "");
    } else {
      out.push(first);
    }
  }
  for (let i = 1; i < more.length; i++) out.push(more[i] as Node);
}
