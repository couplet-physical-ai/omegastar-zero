// Block commands shared with the slash menu and toolbar (features/commands.ts): turn into, duplicate, delete, move.
// `pos` is the position just before a block (the drag handle's target); without it the selection's block is used.
import { Extension, type CommandProps } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection, Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import { blockAt, type BlockRef } from "./target";
import { turnInto } from "./turnInto";
import { announcePlugin, MOVED, type Moved } from "./announce";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    osBlocks: {
      /** Turns the selected blocks into `type` (paragraph, heading {level}, lists, blockquote, codeBlock, panel, expand). */
      osTurnInto: (type: string, attrs?: Record<string, unknown>) => ReturnType;
      /** Inserts a copy of the block right after it (the copy gets fresh blockIds) and puts the caret in it. */
      osDuplicateBlock: (pos?: number) => ReturnType;
      /** Deletes the block (an only list item takes its list with it). */
      osDeleteBlock: (pos?: number) => ReturnType;
      /** Swaps the block with its previous or next sibling. */
      osMoveBlock: (dir: "up" | "down", pos?: number) => ReturnType;
    };
  }
}

/** Containers that must keep one child: deleting their last block leaves an empty paragraph. */
const KEEP_ONE = new Set(["doc", "column", "tableCell", "tableHeader", "blockquote", "panel", "expand"]);

function caretInto(tr: Transaction, start: number, node: PMNode): void {
  if (node.isAtom && NodeSelection.isSelectable(node)) tr.setSelection(NodeSelection.create(tr.doc, start));
  else tr.setSelection(Selection.near(tr.doc.resolve(start + 1)));
}

function duplicate({ state, tr, dispatch }: CommandProps, pos?: number): boolean {
  const ref = blockAt(state, pos);
  if (!ref) return false;
  if (dispatch) {
    const at = ref.pos + ref.node.nodeSize;
    tr.insert(at, ref.node);
    caretInto(tr, at, ref.node);
    tr.scrollIntoView();
  }
  return true;
}

/** The range to delete for `ref`: an only child goes with its parent, up to a container that keeps one. */
function deletionRange(doc: PMNode, ref: BlockRef): { from: number; to: number; refill: boolean } {
  const $p = doc.resolve(ref.pos);
  let from = ref.pos;
  let to = ref.pos + ref.node.nodeSize;
  for (let d = $p.depth; d >= 0; d -= 1) {
    const parent = $p.node(d);
    if (parent.childCount > 1) return { from, to, refill: false };
    if (KEEP_ONE.has(parent.type.name)) return { from, to, refill: true };
    from = $p.before(d);
    to = $p.after(d);
  }
  return { from, to, refill: true };
}

function remove({ state, tr, dispatch }: CommandProps, pos?: number): boolean {
  const ref = blockAt(state, pos);
  if (!ref) return false;
  if (dispatch) {
    const { from, to, refill } = deletionRange(tr.doc, ref);
    if (refill) tr.replaceWith(from, to, state.schema.nodes.paragraph!.create());
    else tr.delete(from, to);
    const at = Math.min(from, tr.doc.content.size);
    tr.setSelection(refill ? Selection.near(tr.doc.resolve(at + 1)) : Selection.near(tr.doc.resolve(at), -1));
    tr.scrollIntoView();
  }
  return true;
}

/** Where the selection sat inside the moved block, to restore it after the move. */
function relativeSelection(tr: Transaction, ref: BlockRef): ((start: number) => Selection) | null {
  const sel = tr.selection;
  const end = ref.pos + ref.node.nodeSize;
  if (sel instanceof NodeSelection && sel.from === ref.pos) return (start) => NodeSelection.create(tr.doc, start);
  if (sel.from <= ref.pos || sel.to >= end) return null;
  const a = sel.anchor - ref.pos;
  const h = sel.head - ref.pos;
  return (start) => TextSelection.create(tr.doc, start + a, start + h);
}

function move({ state, tr, dispatch }: CommandProps, dir: "up" | "down", pos?: number): boolean {
  const ref = blockAt(state, pos);
  if (!ref) return false;
  const $p = tr.doc.resolve(ref.pos);
  const sib = $p.index() + (dir === "up" ? -1 : 1);
  if (sib < 0 || sib >= $p.parent.childCount) return false;
  if (!dispatch) return true;
  const other = $p.parent.child(sib);
  const restore = relativeSelection(tr, ref);
  const end = ref.pos + ref.node.nodeSize;
  let start: number;
  if (dir === "up") {
    start = ref.pos - other.nodeSize;
    tr.delete(ref.pos, end).insert(start, ref.node);
  } else {
    start = ref.pos + other.nodeSize;
    tr.insert(end + other.nodeSize, ref.node).delete(ref.pos, end);
  }
  tr.setSelection(restore ? restore(start) : Selection.near(tr.doc.resolve(start + 1)));
  tr.setMeta(MOVED, { pos: start, dir } satisfies Moved);
  tr.scrollIntoView();
  return true;
}

export const BlockCommands = Extension.create({
  name: "osBlocks",
  addCommands() {
    return {
      osTurnInto: (type, attrs) => (props) => turnInto(props, type, attrs),
      osDuplicateBlock: (pos) => (props) => duplicate(props, pos),
      osDeleteBlock: (pos) => (props) => remove(props, pos),
      osMoveBlock: (dir, pos) => (props) => move(props, dir, pos),
    };
  },
  addProseMirrorPlugins() {
    return [announcePlugin()];
  },
});
