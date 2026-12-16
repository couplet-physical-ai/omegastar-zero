// When the selection bubble may show: a settled, non-blank text selection outside code, with no other popover
// open and not the selection a dismissed popover handed back (bug 12). Read-only shows it only for comments.
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { suggestStore } from "../../../suggest";
import type { FormatStorage } from "../extension";

export interface BubbleEnv {
  storage: FormatStorage;
  /** The app handles "Comment" (read-only readers can still comment). */
  canComment: boolean;
  /** The pointer is still down (drag-selecting). */
  pointerDown: boolean;
  /** An element of the bubble itself holds focus. */
  ownFocus: boolean;
}

/** A popover the reader opened (slash menu, a picker, the link form, an open menu, a dialog) is up: the bubble stays
 * away. Only `data-os-popover` counts; hover affordances (block and table handles, tips) and bars never do. */
export function otherPopoverOpen(): boolean {
  if (suggestStore.get()) return true;
  return !!document.querySelector("[data-os-popover]:not(.os-fmt-bubblepop)");
}

/** True while `from..to` is the quiet selection; any other selection ends it. */
export function isQuiet(storage: FormatStorage, from: number, to: number): boolean {
  const q = storage.quiet;
  if (!q) return false;
  if (q.from === from && q.to === to) return true;
  storage.quiet = null;
  return false;
}

function inCode(editor: Editor): boolean {
  const { $from, $to } = editor.state.selection;
  return !!$from.parent.type.spec.code || !!$to.parent.type.spec.code;
}

function selectable(editor: Editor): boolean {
  const sel = editor.state.selection;
  if (!(sel instanceof TextSelection) || sel.empty || inCode(editor)) return false;
  return editor.state.doc.textBetween(sel.from, sel.to, " ", " ").trim() !== "";
}

function busy(editor: Editor, env: BubbleEnv): boolean {
  return editor.isDestroyed || env.pointerDown || env.storage.linkFormOpen;
}

/** Editing needs the editor (or the bubble) focused; reading needs the app to take comments. */
function wanted(editor: Editor, env: BubbleEnv): boolean {
  if (!editor.isEditable) return env.canComment;
  return editor.view.hasFocus() || env.ownFocus;
}

export function shouldShowBubble(editor: Editor, env: BubbleEnv): boolean {
  if (busy(editor, env)) return false;
  const { from, to } = editor.state.selection;
  if (isQuiet(env.storage, from, to) || !selectable(editor)) return false;
  return wanted(editor, env) && !otherPopoverOpen();
}
