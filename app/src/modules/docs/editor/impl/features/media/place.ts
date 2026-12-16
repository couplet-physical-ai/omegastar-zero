// Where media blocks go: block boundaries that accept the node, next to the caret, under a drop, or in a group.
import { NodeSelection, type EditorState } from "@tiptap/pm/state";
import type { Node as PMNode, NodeType } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";

/** Can a block of `type` be inserted at boundary `pos`? */
export function fits(doc: PMNode, pos: number, type: NodeType): boolean {
  if (pos < 0 || pos > doc.content.size) return false;
  const $p = doc.resolve(pos);
  if ($p.parent.inlineContent) return false;
  const i = $p.index();
  return $p.parent.canReplaceWith(i, i, type);
}

/** The boundary nearest `pos` that accepts `type`: `pos` itself, else out of the textblock and up the tree. */
export function boundary(doc: PMNode, pos: number, type: NodeType, after: boolean): number {
  const $p = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  if (!$p.parent.inlineContent && fits(doc, $p.pos, type)) return $p.pos;
  for (let d = $p.depth; d >= 1; d -= 1) {
    const cand = after ? $p.after(d) : $p.before(d);
    if (fits(doc, cand, type)) return cand;
  }
  return doc.content.size;
}

/** Where a picked/pasted block goes: before an empty line or a line whose start holds the caret, else after it. */
export function insertPos(state: EditorState, type: NodeType): number {
  const sel = state.selection;
  if (sel instanceof NodeSelection && sel.node.isBlock) return boundary(state.doc, sel.to, type, true);
  const $f = sel.$from;
  const before = $f.parent.isTextblock && $f.parentOffset === 0 && sel.empty;
  return boundary(state.doc, before ? $f.pos : sel.$to.pos, type, !before);
}

/** True when the caret sits alone in an empty paragraph (where a pasted URL may become a block). */
export function onEmptyLine(state: EditorState): boolean {
  const { $from, empty } = state.selection;
  return empty && $from.parent.type.name === "paragraph" && $from.parent.content.size === 0;
}

function blockAt(view: EditorView, inside: number): { pos: number; node: PMNode } | null {
  if (inside < 0) return null;
  const node = view.state.doc.nodeAt(inside);
  return node && (node.isTextblock || node.isAtom) ? { pos: inside, node } : null;
}

/** The boundary a file dropped at (x, y) lands on: before or after the block under the pointer, by its middle. */
export function dropTarget(view: EditorView, x: number, y: number, type: NodeType): number | null {
  let hit: ReturnType<EditorView["posAtCoords"]> = null;
  try {
    hit = view.posAtCoords({ left: x, top: y });
  } catch {
    return null;
  }
  if (!hit) return null;
  const doc = view.state.doc;
  const b = blockAt(view, hit.inside);
  if (!b) {
    const $p = doc.resolve(hit.pos);
    const after = !$p.parent.inlineContent || $p.parentOffset > $p.parent.content.size / 2;
    return boundary(doc, hit.pos, type, after);
  }
  const dom = view.nodeDOM(b.pos);
  const r = dom instanceof Element ? dom.getBoundingClientRect() : null;
  const after = r ? y > r.top + r.height / 2 : true;
  const cand = after ? b.pos + b.node.nodeSize : b.pos;
  return fits(doc, cand, type) ? cand : boundary(doc, b.pos + 1, type, after);
}

const attachmentOf = (n: PMNode | null | undefined) => (n?.attrs.attachmentId as string | undefined) ?? "";

/** Group placement: from the anchor, step back over later siblings and forward over earlier ones already placed. */
export function groupPlace(doc: PMNode, pos: number, earlier: Set<string>, later: Set<string>): number {
  let p = pos;
  while (later.size && later.has(attachmentOf(doc.resolve(p).nodeBefore))) p -= doc.resolve(p).nodeBefore!.nodeSize;
  while (earlier.size && earlier.has(attachmentOf(doc.resolve(p).nodeAfter))) p += doc.resolve(p).nodeAfter!.nodeSize;
  return p;
}
