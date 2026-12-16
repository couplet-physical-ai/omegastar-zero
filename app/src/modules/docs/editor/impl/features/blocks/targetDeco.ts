// Marks the block the open block menu (or a drag) acts on with a node decoration, mapped through edits.
import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export type TargetMark = { pos: number; cls: "is-menu" | "is-dragging" } | null;

const key = new PluginKey<DecorationSet>("osBlockTarget");

/** Marks the block at `pos` (null clears). A meta-only transaction, so it works read-only too. */
export function markTarget(editor: Editor, mark: TargetMark): void {
  if (editor.isDestroyed) return;
  try {
    editor.view.dispatch(editor.state.tr.setMeta(key, mark).setMeta("addToHistory", false));
  } catch {
    // Not mounted (yet or any more): nothing is marked.
  }
}

export const BlockTarget = Extension.create({
  name: "osBlockTarget",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, set) {
            const mark = tr.getMeta(key) as TargetMark | undefined;
            if (mark === undefined) return set.map(tr.mapping, tr.doc);
            const node = mark ? tr.doc.nodeAt(mark.pos) : null;
            if (!mark || !node) return DecorationSet.empty;
            return DecorationSet.create(tr.doc, [Decoration.node(mark.pos, mark.pos + node.nodeSize, { class: `os-blk-target ${mark.cls}` })]);
          },
        },
        props: { decorations: (state) => key.getState(state) },
      }),
    ];
  },
});
