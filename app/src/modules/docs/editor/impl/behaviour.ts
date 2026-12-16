// Editor-wide commands and keys that are not tied to one node: alignment, indent, block conversions.
import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import type { TextAlign } from "../../schema/types";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    osBehaviour: {
      setTextAlign: (align: TextAlign | null) => ReturnType;
      /** Indents the selected paragraphs and headings one step (lists sink instead: Tab). */
      indentBlock: () => ReturnType;
      outdentBlock: () => ReturnType;
    };
  }
}

const ALIGNABLE = new Set(["paragraph", "heading"]);
const LIST_ITEMS = new Set(["listItem", "taskItem"]);
export const MAX_INDENT = 8;

type Change = (attrs: Record<string, unknown>) => Record<string, unknown> | null;
type Props = { tr: Transaction; state: EditorState; dispatch?: unknown };

/** Applies `fn` to every alignable textblock in the selection (skipping list items' own text when asked). */
function setOnTextblocks(fn: Change, skipListText = false) {
  return ({ tr, state, dispatch }: Props): boolean => {
    let changed = false;
    const { from, to } = state.selection;
    state.doc.nodesBetween(from, to, (node: PMNode, pos: number, parent: PMNode | null) => {
      if (!ALIGNABLE.has(node.type.name)) return true;
      const next = skipListText && parent && LIST_ITEMS.has(parent.type.name) ? null : fn(node.attrs);
      if (next) {
        changed = true;
        if (dispatch) tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...next });
      }
      return false;
    });
    return changed;
  };
}

const indent = (d: 1 | -1): Change => (a) => {
  const n = Number(a.indent) || 0;
  const next = Math.max(0, Math.min(MAX_INDENT, n + d));
  return next === n ? null : { indent: next };
};

export const Behaviour = Extension.create({
  name: "osBehaviour",
  addCommands() {
    return {
      setTextAlign: (align) => setOnTextblocks((a) => (a.textAlign === align ? null : { textAlign: align })),
      indentBlock: () => setOnTextblocks(indent(1), true),
      outdentBlock: () => setOnTextblocks(indent(-1), true),
    };
  },
});
