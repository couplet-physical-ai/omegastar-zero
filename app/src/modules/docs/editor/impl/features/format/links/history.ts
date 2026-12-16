// Undo steps on Yjs: the editor's history is y-tiptap's UndoManager, so "close the group" = stopCapturing().
import type { EditorState, Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { yUndoPluginKey } from "@tiptap/y-tiptap";

export function closeUndoStep(state: EditorState): void {
  const st = yUndoPluginKey.getState(state) as { undoManager?: { stopCapturing(): void } } | undefined;
  st?.undoManager?.stopCapturing();
}

/** Dispatch `tr` as one undo step of its own, closed on both sides (typing after it never merges in). */
export function dispatchOwnStep(view: EditorView, tr: Transaction): void {
  closeUndoStep(view.state);
  view.dispatch(tr);
  closeUndoStep(view.state);
}
