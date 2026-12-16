// The rich overlay registers its openers per editor, so commands and keys can open pickers and focus bars.
import type { Editor } from "@tiptap/core";

export interface RichUi {
  /** Opens the include picker; with `pos` it edits that include node, otherwise it inserts at the caret. */
  openIncludePicker(pos?: number): boolean;
  /** Moves focus into the floating bar of the layout/atom around the selection (false when none shows). */
  focusBar(): boolean;
}

const registry = new WeakMap<Editor, RichUi>();

export function registerRichUi(editor: Editor, ui: RichUi): () => void {
  registry.set(editor, ui);
  return () => {
    if (registry.get(editor) === ui) registry.delete(editor);
  };
}

export const richUi = (editor: Editor): RichUi | undefined => registry.get(editor);
