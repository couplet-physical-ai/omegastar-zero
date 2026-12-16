// The link under a position, the caret's link, and the link an `<a>` renders: always read from the document now.
import { getMarkRange, type Editor } from "@tiptap/core";
import type { EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

export interface LinkRange {
  from: number;
  to: number;
  href: string;
  text: string;
}

export function linkAt(state: EditorState, pos: number): LinkRange | null {
  const type = state.schema.marks.link;
  if (!type) return null;
  const $pos = state.doc.resolve(Math.max(0, Math.min(pos, state.doc.content.size)));
  const range = getMarkRange($pos, type);
  if (!range) return null;
  let href = "";
  state.doc.nodesBetween(range.from, range.to, (node) => {
    const mark = node.marks.find((m) => m.type === type);
    if (mark && href === "") href = String(mark.attrs.href ?? "");
  });
  return href === "" ? null : { from: range.from, to: range.to, href, text: state.doc.textBetween(range.from, range.to, " ") };
}

/** True when the caret (collapsed) touches a link: Mod-K edits it then. */
export function caretOnLink(state: EditorState): boolean {
  const type = state.schema.marks.link;
  const { selection } = state;
  if (!type || !selection.empty) return false;
  const $c = selection.$from;
  return !!type.isInSet($c.marks()) || !!($c.nodeBefore && type.isInSet($c.nodeBefore.marks));
}

/** The link the caret sits in or at the end of (collapsed selection, editor focused). */
export function caretLink(editor: Editor): LinkRange | null {
  const { state } = editor;
  if (!state.selection.empty || !editor.isFocused || !caretOnLink(state)) return null;
  const pos = state.selection.from;
  const range = linkAt(state, pos) ?? linkAt(state, pos - 1);
  return range && pos > range.from ? range : null;
}

/** The link mark an `<a>` in the editor renders now; null once it is gone, or for a node view's own anchor. */
export function anchorLink(editor: Editor, anchor: Element): LinkRange | null {
  if (editor.isDestroyed || !anchor.isConnected || !editor.view.dom.contains(anchor)) return null;
  return markLinkOf(editor.view, anchor);
}

export function markLinkOf(view: EditorView, anchor: Element): LinkRange | null {
  if (anchor.hasAttribute("data-type")) return null;
  try {
    const pos = view.posAtDOM(anchor, 0);
    const range = linkAt(view.state, pos + 1) ?? linkAt(view.state, pos);
    return range && range.href === anchor.getAttribute("href") ? range : null;
  } catch {
    return null;
  }
}

export const sameRange = (a: LinkRange | null | undefined, b: LinkRange | null | undefined): boolean =>
  a === b || (!!a && !!b && a.from === b.from && a.to === b.to && a.href === b.href && a.text === b.text);
