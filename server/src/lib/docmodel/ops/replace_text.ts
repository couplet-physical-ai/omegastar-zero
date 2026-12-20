// `replace_text` finds the first occurrence within a block's text. Inline atoms (mentions, page links) split text,
// so a match cannot span an atom. The replacement uses the first matched character's marks.
import { type Mark, Node } from "../model.ts";
import { mergeText } from "../norm.ts";
import { schema } from "../schema.ts";
import { OpError } from "./mod.ts";

const ATOM = "\u{FFFC}";

/** Replaces the first occurrence of `find` in `node` (or in its first descendant textblock containing it). */
export function replaceFirst(node: Node, find: string, replace: string, at: [string, number]): void {
  const [blockId, index] = at;
  if (find === "" || find.includes(ATOM)) {
    throw new OpError({ code: "not_allowed", index, message: "`find` must be a non-empty plain string" });
  }
  if (replaceIn(node, find, replace)) return;
  throw new OpError({ code: "text_not_found", index, blockId, find });
}

function replaceIn(node: Node, find: string, replace: string): boolean {
  const s = schema();
  const spec = s.node(node.type)?.[1];
  const textblock = spec !== undefined && (spec.inlineContent(s) || spec.code);
  if (textblock) return replaceInline(node, find, replace);
  return node.content.some((c) => replaceIn(c, find, replace));
}

/**
 * Where each inline node sits in the flattened text: range, and whether it is text (an atom is one `ATOM`).
 * Offsets here are UTF-16 units: the match and every split fall on the same characters as Rust's byte offsets.
 */
interface Span {
  start: number;
  end: number;
  text: boolean;
}

/** The block's text with one `ATOM` per inline atom, and each node's span in it. */
function flatten(content: readonly Node[]): [string, Span[]] {
  const parts: string[] = [];
  const spans: Span[] = [];
  let len = 0;
  for (const n of content) {
    const start = len;
    const piece = n.isText() && n.text !== undefined ? n.text : ATOM;
    parts.push(piece);
    len += piece.length;
    spans.push({ start, end: len, text: n.isText() });
  }
  return [parts.join(""), spans];
}

function replaceInline(node: Node, find: string, replace: string): boolean {
  const [flat, spans] = flatten(node.content);
  const b = flat.indexOf(find);
  if (b < 0) return false;
  const e = b + find.length;
  const first = spans.findIndex((s) => s.text && s.start <= b && b < s.end);
  const marks = first < 0 ? [] : (node.content[first]?.marks.map((m) => m.clone()) ?? []);
  const old = node.content;
  node.content = [];
  node.content = mergeText(splice(old, spans, [b, e], [replace, marks]));
  return true;
}

/** The inline content with `[b, e)` of the flattened text replaced by `with` (text and its marks). */
function splice(
  old: readonly Node[],
  spans: readonly Span[],
  [b, e]: [number, number],
  [text, marks]: [string, readonly Mark[]],
): Node[] {
  const out: Node[] = [];
  let placed = false;
  for (const [i, n] of old.entries()) {
    const sp = spans[i];
    if (sp === undefined) break;
    if (sp.end <= b || sp.start >= e) {
      out.push(n);
      continue;
    }
    const t = n.text ?? "";
    const lo = Math.max(0, b - sp.start);
    const hi = Math.min(e, sp.end) - sp.start;
    if (lo > 0) out.push(Node.text(t.slice(0, lo), n.marks.map((m) => m.clone())));
    if (!placed && text !== "") out.push(Node.text(text, marks.map((m) => m.clone())));
    placed = true;
    if (hi < t.length) out.push(Node.text(t.slice(hi), n.marks.map((m) => m.clone())));
  }
  return out;
}
