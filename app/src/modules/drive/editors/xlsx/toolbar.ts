// The spreadsheet's actions for the OMZ toolbar, built from one snapshot of the editor's state so pressed
// and disabled states are always current. Plain labels; the less used ones are `secondary` (a phone's More menu).
import type { ToolbarAction } from "../shared/types";
import type { CommandKey } from "./commands";

export interface SheetEntry {
  index: number;
  name: string;
  hidden: boolean;
}

export interface ToolbarState {
  canEdit: boolean;
  canUndo: boolean;
  canRedo: boolean;
  bold: boolean;
  italic: boolean;
  alignment: string | null;
  numberFormat: string | null;
  numberFormats: readonly { value: string; label: string }[];
  merged: boolean;
  frozen: boolean;
  /** Which structural commands can run now (selection, protection). */
  can: {
    merge: boolean;
    insertRows: boolean;
    insertColumns: boolean;
    deleteRows: boolean;
    deleteColumns: boolean;
    deleteSheet: boolean;
    renameSheet: boolean;
    freeze: boolean;
  };
  sheets: readonly SheetEntry[];
  activeSheet: number;
  zoom: number;
}

export interface ToolbarHandlers {
  undo(): void;
  redo(): void;
  bold(): void;
  italic(): void;
  numberFormat(format: string): void;
  align(value: "left" | "center" | "right"): void;
  command(key: CommandKey): void;
  showSheet(index: number): void;
  zoom(percent: number): void;
}

export const ZOOMS = [50, 75, 100, 125, 150, 200] as const;

const ALIGNMENTS = [
  { value: "left", label: "Left" },
  { value: "center", label: "Center" },
  { value: "right", label: "Right" },
] as const;

/** Short names for the library's number format presets; anything else keeps the library's label. */
const FORMAT_LABELS: Record<string, string> = {
  General: "Automatic",
  Number: "Number",
  Currency: "Currency",
  Accounting: "Accounting",
  "Short Date": "Date",
  "Long Date": "Long date",
  Time: "Time",
  Percentage: "Percent",
  Fraction: "Fraction",
  Scientific: "Scientific",
  Text: "Plain text",
  Custom: "Custom",
};

export function toolbarActions(state: ToolbarState, on: ToolbarHandlers): ToolbarAction[] {
  const edit = !state.canEdit;
  const visible = state.sheets.filter((sheet) => !sheet.hidden);
  const active = state.sheets.find((sheet) => sheet.index === state.activeSheet);
  const sheetMenu: ToolbarAction[] = [
    ...visible.map((sheet) => ({
      id: `sheet-${sheet.index}`,
      label: sheet.name,
      active: sheet.index === state.activeSheet,
      run: () => on.showSheet(sheet.index),
    })),
    { id: "sheet-add", label: "Add sheet", group: "sheet-edit", disabled: edit, run: () => on.command("addSheet") },
    { id: "sheet-rename", label: "Rename sheet", group: "sheet-edit", disabled: edit || !state.can.renameSheet, run: () => on.command("renameSheet") },
    { id: "sheet-delete", label: "Delete sheet", group: "sheet-edit", disabled: edit || !state.can.deleteSheet || visible.length < 2, run: () => on.command("deleteSheet") },
  ];
  const actions: ToolbarAction[] = [
    { id: "undo", label: "Undo", group: "history", disabled: edit || !state.canUndo, run: on.undo },
    { id: "redo", label: "Redo", group: "history", disabled: edit || !state.canRedo, run: on.redo },
    { id: "bold", label: "Bold", group: "text", active: state.bold, disabled: edit, run: on.bold },
    { id: "italic", label: "Italic", group: "text", active: state.italic, disabled: edit, run: on.italic },
    {
      id: "format",
      label: "Format",
      group: "text",
      disabled: edit,
      menu: state.numberFormats.map((format) => ({
        id: `format-${format.label.toLowerCase().replace(/\W+/g, "-")}`,
        label: FORMAT_LABELS[format.label] ?? format.label,
        active: state.numberFormat === format.value,
        run: () => on.numberFormat(format.value),
      })),
    },
    {
      id: "align",
      label: "Align",
      group: "cells",
      disabled: edit,
      menu: ALIGNMENTS.map((align) => ({
        id: `align-${align.value}`,
        label: align.label,
        active: state.alignment === align.value,
        run: () => on.align(align.value),
      })),
    },
    { id: "merge", label: "Merge", group: "cells", active: state.merged, disabled: edit || !state.can.merge, run: () => on.command("merge") },
    { id: "sheet", label: active?.name ?? "Sheet", group: "sheet", menu: sheetMenu },
    {
      id: "rows",
      label: "Rows & columns",
      group: "view",
      secondary: true,
      disabled: edit,
      menu: [
        { id: "insert-row", label: "Insert row", disabled: !state.can.insertRows, run: () => on.command("insertRows") },
        { id: "insert-column", label: "Insert column", disabled: !state.can.insertColumns, run: () => on.command("insertColumns") },
        { id: "delete-row", label: "Delete row", disabled: !state.can.deleteRows, run: () => on.command("deleteRows") },
        { id: "delete-column", label: "Delete column", disabled: !state.can.deleteColumns, run: () => on.command("deleteColumns") },
      ],
    },
    {
      id: "freeze",
      label: "Freeze",
      group: "view",
      secondary: true,
      active: state.frozen,
      disabled: !state.can.freeze,
      menu: [
        { id: "freeze-selection", label: "Up to the selected cell", run: () => on.command("freeze") },
        { id: "freeze-row", label: "Top row", run: () => on.command("freezeTopRow") },
        { id: "freeze-column", label: "First column", run: () => on.command("freezeFirstColumn") },
        { id: "unfreeze", label: "No frozen rows or columns", disabled: !state.frozen, run: () => on.command("unfreeze") },
      ],
    },
    {
      id: "zoom",
      label: `${Math.round(state.zoom)}%`,
      group: "view",
      secondary: true,
      menu: ZOOMS.map((percent) => ({ id: `zoom-${percent}`, label: `${percent}%`, active: Math.round(state.zoom) === percent, run: () => on.zoom(percent) })),
    },
  ];
  return actions;
}
