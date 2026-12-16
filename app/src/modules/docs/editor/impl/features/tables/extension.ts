// Table commands (insert, attrs, sort, widths, moves), table keys and the spreadsheet paste plugin.
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, TextSelection, type EditorState } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { CellSelection, TableMap, addRow, deleteCellSelection, isInTable, setCellAttr } from "@tiptap/pm/tables";
import type { ColorToken, TableLayout } from "../../../../schema/types";
import { CELL_MIN_WIDTH } from "../../../tableDom";
import type { Anchor } from "../../../ui/Popover";
import { focusTableBar, openPicker } from "./bus";
import { caretInCell, columnWidths, createTable, insertBlock, lineSelection, movedRows, selectedLine, setColumnWidths, tableHere, type Axis } from "./model";
import { handleTablePaste, loadClipboard } from "./paste";
import { limitsPlugin } from "./limits";
import { headerRowCount, sortedRows, type SortDir } from "./sort";

export interface InsertTableOptions {
  rows?: number;
  cols?: number;
  /** First row as header cells (default true). */
  header?: boolean;
  /** Where the size picker opens when rows/cols are missing (default: the caret). */
  anchor?: Anchor | null;
}

const inRange = (i: number, max: number): boolean => i >= 0 && i < max;

/** The table's rows with line `from` moved to `to`; null when it is not a table or either line is out of range. */
function movedLines(table: PMNode, axis: Axis, from: number, to: number): PMNode[] | null {
  if (table.type.spec.tableRole !== "table" || from === to) return null;
  const map = TableMap.get(table);
  const max = axis === "row" ? map.height : map.width;
  return inRange(to, max) && inRange(from, max) ? movedRows(table, axis, from, to) : null;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    osTables: {
      /** Inserts a rows × cols table; without a size, opens the grid size picker. Not inside another table. */
      osInsertTable: (opts?: InsertTableOptions) => ReturnType;
      osTableToggleNumbered: () => ReturnType;
      osTableSetLayout: (layout: TableLayout) => ReturnType;
      osTableSetBackground: (token: ColorToken | null) => ReturnType;
      /** Sorts body rows by the selection's column (header rows stay); one undo step. */
      osTableSort: (dir: SortDir) => ReturnType;
      /** Clears every column width: columns share the table width evenly. */
      osTableDistribute: () => ReturnType;
      /** Makes the selection's column wider (delta > 0) or narrower, in px. */
      osTableResizeColumn: (delta: number) => ReturnType;
      osTableMove: (axis: Axis, dir: -1 | 1) => ReturnType;
      /** Moves row/column `from` to index `to` in the table at `tablePos` (selects it after). */
      osTableMoveLine: (axis: Axis, from: number, to: number, tablePos: number) => ReturnType;
      osTableSelectLine: (axis: Axis, index: number, tablePos: number) => ReturnType;
      osTableClearCells: () => ReturnType;
      osTableAddRowBelow: () => ReturnType;
    };
  }
}

/** Task and decision items use Mod-Enter themselves (toggle), also inside a table cell. */
function inItemWithOwnModEnter(state: EditorState): boolean {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d -= 1) {
    const node = $from.node(d);
    if (node.type.spec.tableRole) return false;
    if (node.type.name === "taskItem" || node.type.name === "decisionItem") return true;
  }
  return false;
}

export const MAX_ROWS = 100;
export const MAX_COLS = 30;
const clamp = (n: number, max: number) => Math.max(1, Math.min(max, Math.floor(n)));

/** Blocks with their own options (rich's Mod-Alt-o); the innermost of these and a table wins the key. */
const OPTION_BLOCKS = new Set(["table", "codeBlock", "panel", "columns", "toc", "childPages", "include"]);

/** Mod-Alt-o (block options) focuses the table toolbar when the table is the innermost options block. */
export function tableIsInnermost(state: EditorState): boolean {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const name = $from.node(d).type.name;
    if (OPTION_BLOCKS.has(name)) return name === "table";
  }
  return false;
}

export const TableTools = Extension.create({
  name: "osTables",
  priority: 150,

  addCommands() {
    return {
      osInsertTable:
        (opts = {}) =>
        ({ state, tr, dispatch, editor }) => {
          if (isInTable(state)) return false;
          if (!opts.rows || !opts.cols) {
            if (dispatch) openPicker(editor, { anchor: opts.anchor ?? null, header: opts.header !== false });
            return true;
          }
          if (!dispatch) return true;
          const pos = insertBlock(tr, createTable(state.schema, clamp(opts.rows, MAX_ROWS), clamp(opts.cols, MAX_COLS), opts.header !== false));
          if (pos >= 0) caretInCell(tr, pos, 0, 0);
          tr.scrollIntoView();
          return true;
        },
      osTableToggleNumbered:
        () =>
        ({ state, tr, dispatch }) => {
          const t = tableHere(state);
          if (!t) return false;
          if (dispatch) tr.setNodeAttribute(t.pos, "numbered", !t.table.attrs.numbered);
          return true;
        },
      osTableSetLayout:
        (layout) =>
        ({ state, tr, dispatch }) => {
          const t = tableHere(state);
          if (!t || state.doc.resolve(t.pos).depth !== 0) return false;
          if (dispatch) tr.setNodeAttribute(t.pos, "layout", layout);
          return true;
        },
      osTableSetBackground:
        (token) =>
        ({ state, dispatch }) =>
          setCellAttr("background", token)(state, dispatch),
      osTableSort:
        (dir) =>
        ({ state, tr, dispatch }) => {
          const t = tableHere(state);
          const rows = t ? sortedRows(t.table, t.left, dir) : null;
          if (!t || !rows) return false;
          if (!dispatch) return true;
          const line = selectedLine(state);
          tr.replaceWith(t.tableStart, t.tableStart + t.table.content.size, rows);
          const sel = line?.axis === "col" ? lineSelection(tr.doc, t.pos, "col", t.left) : null;
          if (sel) tr.setSelection(sel);
          else caretInCell(tr, t.pos, headerRowCount(t.table, t.map), t.left);
          return true;
        },
      osTableDistribute:
        () =>
        ({ state, tr, dispatch }) => {
          const t = tableHere(state);
          if (!t) return false;
          if (dispatch) setColumnWidths(tr, t, Array.from({ length: t.map.width }, () => null));
          return true;
        },
      osTableResizeColumn:
        (delta) =>
        ({ state, tr, dispatch, view }) => {
          const t = tableHere(state);
          if (!t) return false;
          if (!dispatch) return true;
          const widths = columnWidths(view, t);
          widths[t.left] = Math.max(CELL_MIN_WIDTH, widths[t.left]! + delta);
          setColumnWidths(tr, t, widths);
          return true;
        },
      osTableMove:
        (axis, dir) =>
        ({ state, commands }) => {
          const t = tableHere(state);
          if (!t) return false;
          const from = axis === "row" ? (dir < 0 ? t.top : t.bottom - 1) : dir < 0 ? t.left : t.right - 1;
          return commands.osTableMoveLine(axis, from, from + dir, t.pos);
        },
      osTableMoveLine:
        (axis, from, to, tablePos) =>
        ({ tr, dispatch }) => {
          const table = tr.doc.nodeAt(tablePos);
          const rows = table ? movedLines(table, axis, from, to) : null;
          if (!table || !rows) return false;
          if (!dispatch) return true;
          tr.replaceWith(tablePos + 1, tablePos + table.nodeSize - 1, rows);
          const sel = lineSelection(tr.doc, tablePos, axis, to);
          if (sel) tr.setSelection(sel);
          return true;
        },
      osTableSelectLine:
        (axis, index, tablePos) =>
        ({ tr, dispatch }) => {
          const sel = lineSelection(tr.doc, tablePos, axis, index);
          if (!sel) return false;
          if (dispatch) tr.setSelection(sel);
          return true;
        },
      osTableClearCells:
        () =>
        ({ state, tr, dispatch }) => {
          const t = tableHere(state);
          if (!t) return false;
          if (state.selection instanceof CellSelection) return deleteCellSelection(state, dispatch);
          if (!dispatch) return true;
          const off = t.map.map[t.top * t.map.width + t.left];
          const start = t.tableStart + off! + 1;
          tr.replaceWith(start, start + t.table.nodeAt(off!)!.content.size, state.schema.nodes.paragraph!.create());
          tr.setSelection(TextSelection.near(tr.doc.resolve(start)));
          return true;
        },
      osTableAddRowBelow:
        () =>
        ({ state, tr, dispatch }) => {
          const t = tableHere(state);
          if (!t) return false;
          if (!dispatch) return true;
          addRow(tr, t, t.bottom);
          caretInCell(tr, t.pos, t.bottom, t.left);
          tr.scrollIntoView();
          return true;
        },
    };
  },

  addKeyboardShortcuts() {
    return {
      "Mod-Enter": () => !inItemWithOwnModEnter(this.editor.state) && this.editor.commands.osTableAddRowBelow(),
      "Mod-Alt-o": () => {
        if (!tableIsInnermost(this.editor.state) || !this.editor.isEditable) return false;
        focusTableBar(this.editor);
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    const props = {
      handlePaste: (view: EditorView, event: ClipboardEvent) => handleTablePaste(view, event),
      handleDOMEvents: { focus: (view: EditorView) => void (view.editable && loadClipboard()) },
    };
    return [new Plugin({ key: new PluginKey("osTablePaste"), props }), limitsPlugin(this.editor)];
  },
});

// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
