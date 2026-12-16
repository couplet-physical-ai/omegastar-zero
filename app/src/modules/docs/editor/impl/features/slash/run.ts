// Offering and running catalogue items. Feature commands win when registered; built-ins run as one Tiptap chain.
import type { Editor, Range } from "@tiptap/core";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { hasCommand, runCommand, type OsCommand } from "../commands";
import type { SlashItem } from "./catalog";

const commandOf = (editor: Editor, item: SlashItem): OsCommand | null =>
  item.cmd && hasCommand(editor, item.cmd) ? item.cmd : null;

function dryRun(editor: Editor, item: SlashItem): boolean {
  if (!item.chain) return false;
  try {
    return item.chain(editor.can().chain(), editor).run();
  } catch {
    return false;
  }
}

/** Offered when its command is registered, or its built-in chain can run here, and its context rule passes. */
export function isAvailable(editor: Editor, item: SlashItem): boolean {
  if (item.where && !item.where(editor)) return false;
  return !!commandOf(editor, item) || dryRun(editor, item);
}

/** Ends the current Yjs undo capture group, so the pick is its own undo step. */
function breakUndoGroup(editor: Editor): void {
  yUndoPluginKey.getState(editor.state)?.undoManager.stopCapturing();
}

function viaCommand(editor: Editor, range: Range, cmd: OsCommand, args: readonly unknown[]): boolean {
  const text = editor.state.doc.textBetween(range.from, range.to);
  editor.chain().focus().deleteRange(range).run();
  if (runCommand(editor, cmd, ...args)) return true;
  editor.chain().insertContentAt(range.from, { type: "text", text }).run();
  return false;
}

/** Replaces "/query" (`range`) with the item. One undo step brings "/query" back. */
export function pickItem(editor: Editor, range: Range, item: SlashItem): boolean {
  breakUndoGroup(editor);
  const cmd = commandOf(editor, item);
  const ok = cmd
    ? viaCommand(editor, range, cmd, item.args ?? [])
    : !!item.chain && item.chain(editor.chain().focus().deleteRange(range), editor).run();
  breakUndoGroup(editor);
  return ok;
}
