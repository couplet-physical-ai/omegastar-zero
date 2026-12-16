// Table lookups and transforms shared by the commands, toolbar and handles (positions are document positions).
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { CellSelection, TableMap, isInTable, selectedRect, type TableRect } from "@tiptap/pm/tables";
import type { EditorView } from "@tiptap/pm/view";
import { CELL_MIN_WIDTH } from "../../../tableDom";

export type Axis = "row" | "col";

export interface TableHere extends TableRect {
  /** Position of the table node itself. */
  pos: number;
}

/** The table around the selection (caret in a cell or a cell selection), or null. */
export function tableHere(state: EditorState): TableHere | null {
  if (!isInTable(state)) return null;
  const r = selectedRect(state);
  return { ...r, pos: r.tableStart - 1 };
}

/** A new table: `rows` × `cols` empty cells, the first row made of header cells when `header`. */
export function createTable(schema: Schema, rows: number, cols: number, header: boolean): PMNode {
  const { table, tableRow, tableCell, tableHeader } = schema.nodes;
  const row = (type: typeof tableCell) => tableRow!.create(null, Array.from({ length: cols }, () => type!.createAndFill()!));
  return table!.create(null, Array.from({ length: rows }, (_, i) => row(header && i === 0 ? tableHeader : tableCell)));
}

const replacesEmptyParagraph = (tr: Transaction, node: PMNode) => {
  const { $from, empty } = tr.selection;
  if (!empty || $from.depth === 0 || $from.parent.type.name !== "paragraph" || $from.parent.content.size) return false;
  return $from.node(-1).canReplaceWith($from.index(-1), $from.indexAfter(-1), node.type);
};

/** Puts a block where the selection is (an empty paragraph is replaced) and returns its position. */
export function insertBlock(tr: Transaction, node: PMNode): number {
  if (replacesEmptyParagraph(tr, node)) {
    const pos = tr.selection.$from.before();
    tr.replaceWith(pos, tr.selection.$from.after(), node);
    return pos;
  }
  const near = tr.selection.from;
  tr.replaceSelectionWith(node, false);
  let found = -1;
  const lo = Math.max(0, tr.mapping.map(near, -1) - 2);
  tr.doc.nodesBetween(lo, Math.min(tr.doc.content.size, lo + node.nodeSize + 4), (n, p) => {
    if (found < 0 && n === node) found = p;
    return found < 0;
  });
  return found;
}

/** Caret at the start (or end) of the cell at (row, col), clamped, of the table at `tablePos` in `tr.doc`. */
export function caretInCell(tr: Transaction, tablePos: number, row: number, col: number, end = false): void {
  const table = tr.doc.nodeAt(tablePos);
  if (!table) return;
  const map = TableMap.get(table);
  const cellPos = tablePos + 1 + map.map[Math.min(row, map.height - 1) * map.width + Math.min(col, map.width - 1)]!;
  const at = end ? cellPos + tr.doc.nodeAt(cellPos)!.nodeSize - 1 : cellPos + 1;
  tr.setSelection(TextSelection.near(tr.doc.resolve(at), end ? -1 : 1));
}

/** A cell selection covering one whole row or column. */
export function lineSelection(doc: PMNode, tablePos: number, axis: Axis, index: number): CellSelection | null {
  const table = doc.nodeAt(tablePos);
  if (!table || table.type.spec.tableRole !== "table") return null;
  const map = TableMap.get(table);
  const last = axis === "row" ? map.height : map.width;
  if (index < 0 || index >= last) return null;
  const at = (r: number, c: number) => doc.resolve(tablePos + 1 + map.map[r * map.width + c]!);
  if (axis === "row") return CellSelection.rowSelection(at(index, 0), at(index, map.width - 1));
  return CellSelection.colSelection(at(0, index), at(map.height - 1, index));
}

/** Which whole row/column the selection covers, if it is a row or column selection. */
export function selectedLine(state: EditorState): { axis: Axis; index: number } | null {
  const sel = state.selection;
  if (!(sel instanceof CellSelection)) return null;
  const r = selectedRect(state);
  if (sel.isColSelection() && r.right - r.left === 1) return { axis: "col", index: r.left };
  if (sel.isRowSelection() && r.bottom - r.top === 1) return { axis: "row", index: r.top };
  return null;
}

/** Stored or rendered width of one column (px): a stored colwidth wins, then a one-column cell's box. */
function columnWidth(view: EditorView | null, r: TableRect, col: number): number {
  const { map, table, tableStart } = r;
  for (let row = 0; row < map.height; row += 1) {
    const off = map.map[row * map.width + col];
    const cell = table.nodeAt(off!)!;
    const stored = (cell.attrs.colwidth as number[] | null)?.[col - map.colCount(off!)];
    if (stored) return stored;
    const dom = cell.attrs.colspan === 1 ? (view?.nodeDOM(tableStart + off!) as HTMLElement | null) : null;
    const w = dom?.getBoundingClientRect().width;
    if (w) return Math.round(w);
  }
  return CELL_MIN_WIDTH * 2;
}

export function columnWidths(view: EditorView | null, r: TableRect): number[] {
  return Array.from({ length: r.map.width }, (_, c) => columnWidth(view, r, c));
}

const sameWidths = (a: number[] | null, b: number[] | null) => JSON.stringify(a) === JSON.stringify(b);

/** Writes per-column widths (null = fluid) into every cell's colwidth. */
export function setColumnWidths(tr: Transaction, r: TableRect, widths: (number | null)[]): void {
  const seen = new Set<number>();
  for (const off of r.map.map) {
    if (seen.has(off)) continue;
    seen.add(off);
    const cell = r.table.nodeAt(off)!;
    const rect = r.map.findCell(off);
    const slice = widths.slice(rect.left, rect.right);
    const next = slice.every((w) => w) ? (slice as number[]) : null;
    if (!sameWidths(cell.attrs.colwidth, next)) tr.setNodeMarkup(r.tableStart + off, null, { ...cell.attrs, colwidth: next });
  }
}

/** True when some cell spans several rows ("rowspan") or columns ("colspan"). */
export const spans = (table: PMNode, attr: "rowspan" | "colspan") => {
  let found = false;
  table.forEach((row) => row.forEach((cell) => void (found ||= cell.attrs[attr] > 1)));
  return found;
};

function moved<T>(list: T[], from: number, to: number): T[] {
  const out = list.slice();
  out.splice(to, 0, ...out.splice(from, 1));
  return out;
}

/** The table's rows after moving row/column `from` to `to`; null when merged cells cross the line. */
export function movedRows(table: PMNode, axis: Axis, from: number, to: number): PMNode[] | null {
  const rows: PMNode[] = [];
  table.forEach((r) => rows.push(r));
  if (axis === "row") return spans(table, "rowspan") ? null : moved(rows, from, to);
  if (spans(table, "colspan")) return null;
  return rows.map((r) => {
    const cells: PMNode[] = [];
    r.forEach((c) => cells.push(c));
    return r.type.create(r.attrs, moved(cells, from, to));
  });
}
