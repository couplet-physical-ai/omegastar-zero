// Which block the drag handle, the block menu and the block commands act on: list, task and decision items at any
// depth, blocks directly inside a column, otherwise the top-level block.
import type { Node as PMNode, ResolvedPos } from "@tiptap/pm/model";
import { NodeSelection, type EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

export interface BlockRef {
  pos: number;
  node: PMNode;
}

const ITEMS = new Set(["listItem", "taskItem", "decisionItem"]);

/** Can `node`, a child of `parent` (at `parentDepth`), carry its own handle? */
function isTarget(parentDepth: number, parent: PMNode, node: PMNode): boolean {
  if (!node.isBlock) return false;
  return parentDepth === 0 || ITEMS.has(node.type.name) || parent.type.name === "column";
}

/** The innermost target among the ancestors of `$p` (depth ≥ 1). */
export function targetAround($p: ResolvedPos): BlockRef | null {
  for (let d = $p.depth; d >= 1; d -= 1) {
    if (isTarget(d - 1, $p.node(d - 1), $p.node(d))) return { pos: $p.before(d), node: $p.node(d) };
  }
  return null;
}

/** The target that starts at `pos` (a block boundary) or contains it. */
export function targetAtPos(doc: PMNode, pos: number): BlockRef | null {
  const $p = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  const after = $p.nodeAfter;
  if (after && isTarget($p.depth, $p.parent, after)) return { pos: $p.pos, node: after };
  return targetAround($p);
}

/** The block the selection is in (a selected block node counts as itself). */
export function selectionTarget(state: EditorState): BlockRef | null {
  const sel = state.selection;
  if (sel instanceof NodeSelection && sel.node.isBlock) return targetAtPos(state.doc, sel.from);
  return targetAround(sel.$from) ?? targetAtPos(state.doc, sel.from);
}

/** The exact block at `pos` when it is one, else the target around it; no `pos` = the selection's block. */
export function blockAt(state: EditorState, pos?: number): BlockRef | null {
  if (pos == null) return selectionTarget(state);
  const node = state.doc.nodeAt(pos);
  if (node?.isBlock) return { pos, node };
  return targetAtPos(state.doc, pos);
}

/** The target under the pointer; x is clamped into the text column so the gutter counts as its row. */
export function targetAtCoords(view: EditorView, x: number, y: number): BlockRef | null {
  const body = view.dom.getBoundingClientRect();
  if (y < body.top || y > body.bottom) return null;
  const left = Math.min(Math.max(x, body.left + 2), body.right - 2);
  const hit = view.posAtCoords({ left, top: y });
  if (!hit) return null;
  const { doc } = view.state;
  if (hit.inside < 0) return targetAtPos(doc, hit.pos);
  const node = doc.nodeAt(hit.inside);
  const $at = doc.resolve(hit.inside);
  if (node && isTarget($at.depth, $at.parent, node)) return { pos: hit.inside, node };
  return targetAround($at);
}

/** The node's own blockId, else the nearest ancestor's. */
export function blockIdOf(doc: PMNode, ref: BlockRef): string | null {
  if (typeof ref.node.attrs.blockId === "string") return ref.node.attrs.blockId;
  const $p = doc.resolve(ref.pos);
  for (let d = $p.depth; d > 0; d -= 1) {
    const id = $p.node(d).attrs.blockId;
    if (typeof id === "string") return id;
  }
  return null;
}

/** Position of the first textblock inside the block (the block itself when it is one). */
export function firstTextblock(ref: BlockRef): number | null {
  if (ref.node.isTextblock) return ref.pos;
  let found: number | null = null;
  ref.node.descendants((n, p) => {
    if (found !== null) return false;
    if (n.isTextblock) found = ref.pos + 1 + p;
    return found === null;
  });
  return found;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
