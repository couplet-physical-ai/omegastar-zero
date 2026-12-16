// Recovery's edits, one per dispatch. y-sync turns all of a dispatch's edits in one block into one replace of the text
// between them: that re-types the text in between as new items, and two such replaces at once double it.
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";

export type Del = [number, number];

export class Writer {
  private readonly map = new Mapping();
  private ok: boolean;

  /** Positions given to the edits are in the doc as it was when the writer was made. */
  constructor(
    private readonly view: EditorView,
    can: boolean,
    private readonly meta: (tr: Transaction) => void,
  ) {
    this.ok = can;
  }

  /** Deletes the ranges; how many went through. */
  dels(ranges: readonly Del[]): number {
    let n = 0;
    for (const [a, b] of ranges) n += this.edit(a, b, "", false) ? 1 : 0;
    return n;
  }

  /** One ordinary local edit (it syncs like typing). After a refused or reshaped one, nothing more is written. */
  edit(from: number, to: number, text: string, caret: boolean): boolean {
    if (!this.ok) return false;
    const before = this.view.state;
    const tr = before.tr;
    const a = this.map.map(from, 1);
    if (text) tr.insertText(text, a);
    else tr.delete(a, Math.max(a, this.map.map(to, -1)));
    if (caret) tr.setSelection(TextSelection.create(tr.doc, a + text.length));
    this.meta(tr);
    this.view.dispatch(tr);
    const landed = this.view.state !== before;
    this.ok = landed && this.view.state.doc === tr.doc;
    this.map.appendMapping(tr.mapping);
    return landed;
  }
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
