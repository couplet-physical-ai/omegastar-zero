// Plain-text search over a ProseMirror doc: one string per textblock (inline atoms count as one character, so an
// offset maps straight to a position). Matches never cross blocks. Linear in the doc size.
import type { Node as PMNode } from "@tiptap/pm/model";

export interface FindOptions {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
}

export interface Match {
  from: number;
  to: number;
}

/** More than this many matches are not decorated or counted exactly ("10000+"). */
export const MAX_MATCHES = 10000;
const ATOM = "\ufffc";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function findRegExp(o: FindOptions): RegExp | null {
  if (!o.query) return null;
  const body = escape(o.query);
  const src = o.wholeWord ? `(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])` : body;
  return new RegExp(src, `gu${o.caseSensitive ? "" : "i"}`);
}

function blockText(node: PMNode): string {
  let s = "";
  node.forEach((child) => {
    s += child.isText ? child.text! : ATOM.repeat(child.nodeSize);
  });
  return s;
}

export function search(doc: PMNode, o: FindOptions): Match[] {
  const re = findRegExp(o);
  const out: Match[] = [];
  if (!re) return out;
  doc.descendants((node, pos) => {
    if (out.length >= MAX_MATCHES) return false;
    if (!node.isTextblock) return true;
    const text = blockText(node);
    re.lastIndex = 0;
    for (let m = re.exec(text); m && out.length < MAX_MATCHES; m = re.exec(text)) {
      if (m[0].length === 0) re.lastIndex += 1;
      else out.push({ from: pos + 1 + m.index, to: pos + 1 + m.index + m[0].length });
    }
    return false;
  });
  return out;
}

/** Index of the first match at or after `pos` (wrapping to 0). */
export function nearest(matches: Match[], pos: number): number {
  if (!matches.length) return -1;
  let lo = 0;
  let hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (matches[mid]!.from < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo < matches.length ? lo : 0;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
