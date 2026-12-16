// Table frame shared by the live TableView and DocStatic: wrapper div, colgroup widths, numbered/layout flags.
export const CELL_MIN_WIDTH = 48;

export interface CellWidth {
  colspan: number;
  colwidth: number[] | null;
}

export interface TableFrame {
  cols: (number | null)[];
  /** Fixed table width when every column has a width, else the min width. */
  width: string;
  minWidth: string;
}

/** schema.json's (and HTML's) colspan bound, and the most columns a table paints, whatever a peer wrote. */
export const MAX_COLSPAN = 1000;
export const MAX_COLUMNS = 1000;

const spanOf = (v: unknown, max = MAX_COLSPAN): number => (Number.isInteger(v) && (v as number) > 1 ? Math.min(v as number, max) : 1);
const widthOf = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

/** The widest table painted (px). Valid widths reach 1000 x 10000 px, so wider ones scale down (at least the
 * minimum per column: 1000 x 48 px fits). */
export const MAX_TABLE_WIDTH = 50_000;

const sumOf = (cols: (number | null)[], min: number) => cols.reduce<number>((t, w) => t + Math.max(w ?? min, min), 0);

/** Stored widths summing past MAX_TABLE_WIDTH, scaled down in proportion. */
function fit(cols: (number | null)[], min: number): (number | null)[] {
  const total = sumOf(cols, min);
  if (total <= MAX_TABLE_WIDTH) return cols;
  return cols.map((w) => (w === null ? null : Math.max(min, Math.floor((Math.max(w, min) * MAX_TABLE_WIDTH) / total))));
}

export function tableFrame(firstRow: CellWidth[], cellMinWidth = CELL_MIN_WIDTH): TableFrame {
  const raw: (number | null)[] = [];
  for (const cell of firstRow) {
    const span = Math.min(spanOf(cell.colspan), MAX_COLUMNS - raw.length);
    for (let j = 0; j < span; j += 1) raw.push(widthOf(cell.colwidth?.[j]));
  }
  const cols = fit(raw, cellMinWidth);
  const fixed = cols.every((w) => w !== null);
  const total = sumOf(cols, cellMinWidth);
  return { cols, width: fixed ? `${total}px` : "", minWidth: fixed ? "" : `${total}px` };
}

export const colStyle = (w: number | null, cellMinWidth = CELL_MIN_WIDTH): string => (w ? `width: ${Math.max(w, cellMinWidth)}px` : `min-width: ${cellMinWidth}px`);

/** Display floor per table (static and live): past it the first rows within it paint, read-only, then
 * "N more rows not shown" and a CSV copy of every row. Layout costs about 15 µs a cell in Chromium. */
export const MAX_TABLE_CELLS = 100_000;
/** Authoring cap: no local paste, insert or create makes a table larger than this (typing never counts). */
export const MAX_AUTHOR_CELLS = 20_000;
/** Cells and rows painted across a page's tables in document order (rows cost DOM at any width); a table past
 * either paints collapsed behind "Show table". */
export const MAX_PAGE_CELLS = 300_000;
export const MAX_PAGE_ROWS = 20_000;
/** A block's painted [cells, rows] in tables, nested ones too. */
export type Painted = [number, number];
const MAX_ROWSPAN = 65534;

/** A table's size in cells counts slots, as prosemirror-tables' TableMap allocates them and docs-model's check
 * counts: the most columns a row covers (rowspans included) x rows. */
export interface Fit {
  /** Whole rows within the limit, and their slots. */
  rows: number;
  cells: number;
  over: boolean;
}

/** One row as the count needs it: its cells' colspans summed, and [rowspan, colspan] of each cell spanning rows. */
export interface RowSpans {
  sum: number;
  tall: number[];
}

/** A row of `n` cells, `attrs(c)` the cell's attributes; spans clamped as the schema does. */
export function rowSpans(n: number, attrs: (c: number) => { colspan?: unknown; rowspan?: unknown } | null | undefined): RowSpans {
  const out: RowSpans = { sum: 0, tall: [] };
  for (let c = 0; c < n; c += 1) {
    const a = attrs(c);
    const cs = spanOf(a?.colspan);
    const rs = spanOf(a?.rowspan, MAX_ROWSPAN);
    out.sum += cs;
    if (rs > 1) out.tall.push(rs, cs);
  }
  return out;
}

/** The first rows whose slots stay within the floor (a rowspan stops at the last row); reads rows only until the
 * floor is passed. */
export function fitRows(count: number, row: (r: number) => RowSpans): Fit {
  const ends: number[] = [];
  let carry = 0;
  let width = 0;
  for (let r = 0; r < count; r += 1) {
    carry -= ends[r] ?? 0;
    const { sum, tall } = row(r);
    const w = Math.max(width, sum + carry);
    if (w * (r + 1) > MAX_TABLE_CELLS) return { rows: r, cells: width * r, over: true };
    width = w;
    for (let i = 0; i < tall.length; i += 2) {
      const end = Math.min(r + tall[i]!, count);
      carry += tall[i + 1]!;
      ends[end] = (ends[end] ?? 0) + tall[i + 1]!;
    }
  }
  return { rows: count, cells: width * count, over: false };
}

const rowWord = (n: number) => (n === 1 ? "row" : "rows");
const num = (n: number) => n.toLocaleString("en-US");
export const moreRowsText = (n: number) => `Too large to show in full or edit here (over 100,000 cells): ${num(n)} more ${rowWord(n)} not shown`;
export const showTableText = (n: number) => `Show table (${num(n)} ${rowWord(n)})`;
export const COPY_CSV_TEXT = "Copy table as CSV";

/** Collapsed tables a reader opened, by blockId: static and live alike, so the takeover keeps them open. */
export const shownTables = new Set<string>();

/** Top-level blocks whose tables would push the page past MAX_PAGE_CELLS or MAX_PAGE_ROWS, in document order
 * (shown ones still count; collapsed ones paint nothing, so count nothing): one pass over the top-level blocks. */
export function pagePlan<N>(blocks: readonly N[], painted: (b: N) => Painted, shown: (b: N) => boolean): Set<N> {
  const out = new Set<N>();
  let cells = 0;
  let rows = 0;
  for (const b of blocks) {
    const [c, r] = painted(b);
    if ((cells + c > MAX_PAGE_CELLS || rows + r > MAX_PAGE_ROWS) && !shown(b)) out.add(b);
    else {
      cells += c;
      rows += r;
    }
  }
  return out;
}

/** Attributes on the wrapper div (the table element keeps only width styles). */
export function tableWrapperAttrs(attrs: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = { class: "tableWrapper" };
  if (typeof attrs.blockId === "string" && attrs.blockId) out["data-block-id"] = attrs.blockId;
  if (attrs.numbered === true) out["data-numbered"] = "true";
  if (attrs.layout === "wide" || attrs.layout === "full") out["data-layout"] = attrs.layout;
  return out;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
