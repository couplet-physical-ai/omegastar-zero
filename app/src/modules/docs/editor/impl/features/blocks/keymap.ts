// Block keys (ui/shortcuts.ts is the table the sheet and tooltips read). Mod-z after a rule is Collaboration's
// undo (it starts a new undo step before every rule); the low keymap only gets Tabs nobody else used.
import { Extension, type Editor } from "@tiptap/core";
import type { ResolvedPos } from "@tiptap/pm/model";
import { bus } from "./bus";

const ITEMS = new Set(["listItem", "taskItem", "decisionItem"]);
const LEVELS = [1, 2, 3, 4, 5, 6] as const;

function inListItem($p: ResolvedPos): boolean {
  for (let d = $p.depth; d > 0; d -= 1) if (ITEMS.has($p.node(d).type.name)) return true;
  return false;
}

const call = (fn?: () => void): boolean => {
  if (!fn) return false;
  fn();
  return true;
};

function toggleHeading(editor: Editor, level: number): boolean {
  const { parent } = editor.state.selection.$from;
  const isIt = parent.type.name === "heading" && parent.attrs.level === level;
  return isIt ? editor.commands.osTurnInto("paragraph") : editor.commands.osTurnInto("heading", { level });
}

/** Confluence's bulleted-list key. Claimed even where no list fits, so Tiptap's quote binding never sees it. */
function confluenceBullets(editor: Editor): boolean {
  if (!editor.isEditable) return false;
  editor.commands.toggleBulletList();
  return true;
}

/** Extra block shortcuts not (yet) in ui/shortcuts.ts; the sheet lists them too. */
export const EXTRA_KEYS = {
  duplicate: "Mod-d",
  moveUp: "Mod-Shift-ArrowUp",
  moveDown: "Mod-Shift-ArrowDown",
} as const;

export const BlockKeymap = Extension.create({
  name: "osBlockKeymap",
  priority: 1100,
  addKeyboardShortcuts() {
    const ed = () => this.editor;
    const headings = Object.fromEntries(LEVELS.map((l) => [`Mod-Alt-${l}`, () => toggleHeading(ed(), l)]));
    return {
      Backspace: () => ed().commands.osUndoInputRule(),
      "Mod-Alt-0": () => ed().commands.osTurnInto("paragraph"),
      "Mod-Shift-b": () => confluenceBullets(ed()),
      ...headings,
      "Alt-Enter": () => bus(ed()).openBlockMenu?.() ?? false,
      "Mod-f": () => call(bus(ed()).openFind),
      "Mod-/": () => call(bus(ed()).openShortcuts),
      [EXTRA_KEYS.duplicate]: () => ed().commands.osDuplicateBlock(),
      [EXTRA_KEYS.moveUp]: () => ed().commands.osMoveBlock("up"),
      [EXTRA_KEYS.moveDown]: () => ed().commands.osMoveBlock("down"),
    };
  },
});

export const TabKeymap = Extension.create({
  name: "osTabKeymap",
  priority: 10,
  addKeyboardShortcuts() {
    const sel = () => this.editor.state.selection.$from;
    return {
      Tab: () => {
        if (sel().parent.type.spec.code) return false;
        if (inListItem(sel())) return true;
        this.editor.commands.indentBlock();
        return true;
      },
      "Shift-Tab": () => {
        if (sel().parent.type.spec.code) return false;
        return inListItem(sel()) || this.editor.commands.outdentBlock();
      },
    };
  },
});
