// Which inline popover is open. Its atom is found from the selection, never from a stored position: y-sync
// restores selections across remote edits, so a popover follows its node (selected, or just before the caret).
import { NodeSelection, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Editor } from "@tiptap/core";

export type PopKind = "person" | "date" | "status" | "math" | "entity" | "emoji";

export interface Pop {
  kind: PopKind;
  /** Inserted by the command that opened it: closing it empty removes it. */
  isNew?: boolean;
  /** Date picker opened by `//` or the insert command: the editor keeps focus, arrow keys move the date. */
  passive?: boolean;
}

export interface PopAt extends Pop {
  pos: number;
  node: PMNode | null;
}

export const popKey = new PluginKey<Pop | null>("osInlinePop");

/** The atom each popover edits (null = a picker that inserts at the caret). */
export const POP_NODE: Record<PopKind, string | null> = { person: "mention", date: "date", status: "status", math: "math", entity: null, emoji: null };

export function locate(state: EditorState, pop: Pop): PopAt | null {
  const type = POP_NODE[pop.kind];
  const sel = state.selection;
  if (!type) return { ...pop, pos: sel.from, node: null };
  if (pop.passive) {
    const before = sel.empty ? sel.$from.nodeBefore : null;
    return before?.type.name === type ? { ...pop, pos: sel.from - before.nodeSize, node: before } : null;
  }
  return sel instanceof NodeSelection && sel.node.type.name === type ? { ...pop, pos: sel.from, node: sel.node } : null;
}

/** Plugin state step: meta opens/closes; otherwise the popover lives while its atom is still where it looks. */
export function applyPop(tr: Transaction, prev: Pop | null, state: EditorState): Pop | null {
  const meta = tr.getMeta(popKey) as Pop | null | undefined;
  const next = meta === undefined ? prev : meta;
  return next && locate(state, next) ? next : null;
}

export const currentPop = (state: EditorState): PopAt | null => {
  const pop = popKey.getState(state);
  return pop ? locate(state, pop) : null;
};

export type CloseMode = "stay" | "after" | "remove";

/** Closes the popover: `after` puts the caret after the atom and refocuses, `remove` deletes an unfinished one. */
export function closePop(editor: Editor, mode: CloseMode, attrs?: Record<string, unknown>): void {
  if (editor.isDestroyed) return;
  const { state, view } = editor;
  const at = currentPop(state);
  const tr = state.tr.setMeta(popKey, null);
  if (at?.node && attrs) for (const [k, v] of Object.entries(attrs)) tr.setNodeAttribute(at.pos, k, v);
  if (at?.node && mode === "remove") tr.delete(at.pos, at.pos + at.node.nodeSize);
  else if (at?.node && mode === "after") tr.setSelection(TextSelection.create(tr.doc, at.pos + at.node.nodeSize));
  view.dispatch(tr);
  if (mode !== "stay") view.focus();
}

/** Live attribute update on the open popover's atom (an AttrStep: the node is never replaced). */
export function setPopAttrs(editor: Editor, attrs: Record<string, unknown>): void {
  const at = currentPop(editor.state);
  if (!at?.node || !editor.isEditable) return;
  const tr = editor.state.tr;
  for (const [k, v] of Object.entries(attrs)) tr.setNodeAttribute(at.pos, k, v);
  editor.view.dispatch(tr);
}

export function openPop(tr: Transaction, pop: Pop, nodePos?: number): Transaction {
  if (nodePos !== undefined && !pop.passive) tr.setSelection(NodeSelection.create(tr.doc, nodePos));
  return tr.setMeta(popKey, pop);
}
