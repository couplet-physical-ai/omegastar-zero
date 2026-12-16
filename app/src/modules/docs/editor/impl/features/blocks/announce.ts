// After a block moves (Mod-Shift-Arrow, the block menu, or a drop from the handle), one polite live region beside the
// editor says where it went: "Moved Heading 2 up, position 3 of 12".
import { NodeSelection, Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { blockName } from "../../blockNames";

/** Meta a move command sets: the block's new position and the direction it went. */
export const MOVED = "osMoved";
export type Moved = { pos: number; dir: "up" | "down" };
type Said = { text: string; n: number } | null;
const key = new PluginKey<Said>("osAnnounce");

export function movedText(state: EditorState, m: Moved): string | null {
  const node = state.doc.nodeAt(m.pos);
  if (!node) return null;
  const $p = state.doc.resolve(m.pos);
  return `Moved ${blockName(node)} ${m.dir}, position ${$p.index() + 1} of ${$p.parent.childCount}`;
}

/** A drop that moved a block: PM selects the dropped node; up or down against where the drag started. */
function dropped(tr: Transaction, state: EditorState, from: number | null): Moved | null {
  const sel = state.selection;
  if (from === null || tr.getMeta("uiEvent") !== "drop" || !(sel instanceof NodeSelection) || !sel.node.isBlock) return null;
  return sel.from === from ? null : { pos: sel.from, dir: sel.from < from ? "up" : "down" };
}

/** Made on the first announcement, when the editor's DOM sits where the page shows it. */
function makeRegion(view: EditorView): HTMLElement {
  const el = document.createElement("div");
  el.className = "os-sr os-announce";
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  view.dom.after(el);
  return el;
}

/** Where a moving drag started: PM keeps the dragged node selection on `dragging` (not in its public type). */
function dragStart(view: EditorView): number | null {
  const d = view.dragging as { move: boolean; node?: NodeSelection } | null;
  return d?.move && d.node ? d.node.from : null;
}

export function announcePlugin(): Plugin<Said> {
  let dragFrom: number | null = null;
  return new Plugin<Said>({
    key,
    state: {
      init: () => null,
      apply(tr, prev, _old, state) {
        const m = (tr.getMeta(MOVED) as Moved | undefined) ?? dropped(tr, state, dragFrom);
        if (tr.getMeta("uiEvent") === "drop") dragFrom = null;
        const text = m ? movedText(state, m) : null;
        return text ? { text, n: (prev?.n ?? 0) + 1 } : prev;
      },
    },
    props: {
      handleDOMEvents: {
        drop: (view) => ((dragFrom = dragStart(view)), false),
        dragend: () => ((dragFrom = null), false),
      },
    },
    view: () => {
      let n = 0;
      let el: HTMLElement | null = null;
      return {
        update(view) {
          const s = key.getState(view.state);
          if (!s || s.n === n) return;
          n = s.n;
          el ??= makeRegion(view);
          el.textContent = s.text + (n % 2 ? "\u00a0" : "");
        },
        destroy: () => el?.remove(),
      };
    },
  });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
