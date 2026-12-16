// The write lock: a view-level reader (readOnly) or a page holding content this schema cannot build (schemaError).
// Enforced below React: no local transaction may change the doc (only y-sync's own Yjs → ProseMirror ones pass), and
// the undo history is held aside (undo/redo write Yjs directly), then given back when the lock lifts.
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
import type { EditorState } from "@tiptap/pm/state";

/** The one rule every path uses (useEditor options, setEditable, the plugin below). */
export const isLocked = (readOnly: boolean, schemaError: unknown): boolean => readOnly || !!schemaError;

const fromYSync = (tr: Transaction) => !!(tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined)?.isChangeOrigin;

export const lockKey = new PluginKey("osWriteLock");

export function lockExtension(locked: () => boolean) {
  return Extension.create({
    name: "osWriteLock",
    priority: 10_000,
    // Swallowed while locked, before the history extension sees them.
    addKeyboardShortcuts: () => ({ "Mod-z": locked, "Mod-y": locked, "Mod-Shift-z": locked }),
    addProseMirrorPlugins: () => [
      new Plugin({ key: lockKey, filterTransaction: (tr) => !tr.docChanged || !locked() || fromYSync(tr) }),
    ],
  });
}

type Stacks = { undoStack: unknown[]; redoStack: unknown[] };
const undoManagerOf = (state: EditorState | undefined) =>
  state ? (yUndoPluginKey.getState(state) as { undoManager?: Stacks } | undefined)?.undoManager : undefined;

/** Sets the person's undo history aside while locked (undo/redo would write Yjs directly); returns the restore. */
export function holdUndo(state: EditorState | undefined): () => void {
  const um = undoManagerOf(state);
  if (!um) return () => {};
  const held = { undo: um.undoStack, redo: um.redoStack };
  um.undoStack = [];
  um.redoStack = [];
  return () => {
    um.undoStack = [...held.undo, ...um.undoStack];
    um.redoStack = [...held.redo, ...um.redoStack];
  };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
