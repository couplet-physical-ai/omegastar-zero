// The editor's own commands by their stable ids, the ids its ribbon, menus and `hiddenActions` use. They run
// through the element's public `runCommand` and `commandState` (added in the ooxml-ui fork; see FORKS.md).
import type { XlsxEditorElement } from "@christophervr/xlsx-react-viewer";

/** Command ids the OMZ toolbar drives. */
export const COMMAND = {
  merge: "home.merge-center",
  insertRows: "cells.insert-rows",
  insertColumns: "cells.insert-columns",
  deleteRows: "cells.delete-rows",
  deleteColumns: "cells.delete-columns",
  deleteSheet: "sheet.delete",
  renameSheet: "sheet.rename",
  freeze: "view.freeze-panes",
  freezeTopRow: "view.freeze-top-row",
  freezeFirstColumn: "view.freeze-first-column",
  unfreeze: "view.unfreeze",
} as const;

export type CommandKey = keyof typeof COMMAND | "addSheet";

/** Whether the command can run now. */
export const canRun = (editor: XlsxEditorElement, key: keyof typeof COMMAND): boolean => editor.commandState(COMMAND[key]).enabled;

/** Whether the command's toggle is on (merged, frozen). */
export const isOn = (editor: XlsxEditorElement, key: keyof typeof COMMAND): boolean => editor.commandState(COMMAND[key]).checked;

/** Runs one toolbar command, then gives the grid the keyboard back. */
export async function runCommand(editor: XlsxEditorElement, key: CommandKey): Promise<boolean> {
  let ran: boolean;
  if (key === "addSheet") ran = editor.addSheet() >= 0;
  // Freezing again moves the split to the selected cell, as in desktop spreadsheets.
  else if (key === "freeze" && isOn(editor, "freeze")) ran = (await editor.runCommand(COMMAND.unfreeze)) && (await editor.runCommand(COMMAND.freeze));
  else ran = await editor.runCommand(COMMAND[key]);
  // Rename opens the editor's own small dialog, which takes the focus.
  if (key !== "renameSheet") editor.focusGrid();
  return ran;
}
