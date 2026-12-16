// Per-editor openers the keymap calls and the overlay registers (the overlay is unmounted while hidden).
import type { Editor } from "@tiptap/core";

export interface BlocksBus {
  openFind?(): void;
  openShortcuts?(): void;
  /** Opens the block menu for the selection's block; false when there is none. */
  openBlockMenu?(): boolean;
}

const buses = new WeakMap<Editor, BlocksBus>();

export function bus(editor: Editor): BlocksBus {
  let b = buses.get(editor);
  if (!b) {
    b = {};
    buses.set(editor, b);
  }
  return b;
}
