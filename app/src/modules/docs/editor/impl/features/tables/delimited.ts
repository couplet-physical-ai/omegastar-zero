// Plain-text spreadsheet clipboards: TSV (Excel, Sheets, Numbers) and strict CSV, with quoted fields.
export type Grid = string[][];

interface Cursor {
  rows: Grid;
  row: string[];
  field: string;
  quoted: boolean;
}

const endField = (c: Cursor) => {
  c.row.push(c.field);
  c.field = "";
};

const endRow = (c: Cursor) => {
  endField(c);
  c.rows.push(c.row);
  c.row = [];
};

function quotedChar(c: Cursor, text: string, i: number): number {
  if (text[i] !== '"') {
    c.field += text[i];
    return i;
  }
  if (text[i + 1] === '"') {
    c.field += '"';
    return i + 1;
  }
  c.quoted = false;
  return i;
}

function plainChar(c: Cursor, text: string, i: number, sep: string): number {
  const ch = text[i];
  if (ch === '"' && c.field === "") c.quoted = true;
  else if (ch === sep) endField(c);
  else if (ch === "\n" || ch === "\r") {
    endRow(c);
    return ch === "\r" && text[i + 1] === "\n" ? i + 1 : i;
  } else c.field += ch;
  return i;
}

/** Rows of fields; a quoted field may hold the separator, newlines and doubled quotes. */
export function parseDelimited(text: string, sep: "\t" | ","): Grid {
  const c: Cursor = { rows: [], row: [], field: "", quoted: false };
  for (let i = 0; i < text.length; i += 1) i = c.quoted ? quotedChar(c, text, i) : plainChar(c, text, i, sep);
  if (c.field !== "" || c.row.length) endRow(c);
  while (c.rows.length && c.rows[c.rows.length - 1]!.every((f) => f === "")) c.rows.pop();
  return c.rows;
}

const rectangular = (g: Grid) => g.length > 0 && g[0]!.length >= 2 && g.every((r) => r.length === g[0]!.length);
const hasFirstColumn = (g: Grid) => g.some((r) => r[0]!.trim() !== "");

export interface DetectOptions {
  /** The caret is in a table: one line of fields is enough to fill cells. */
  inTable: boolean;
  /** No HTML came with the text, so strict CSV is allowed too. */
  csv: boolean;
}

function tsv(text: string, o: DetectOptions): Grid | null {
  if (!text.includes("\t")) return null;
  const g = parseDelimited(text, "\t");
  const enough = g.length >= 2 || (o.inTable && g.length === 1);
  return enough && rectangular(g) && hasFirstColumn(g) ? g : null;
}

// Prose has ", " after its commas; exported CSV does not (a field opening with a space means "not CSV").
function csv(text: string): Grid | null {
  if (!text.includes(",")) return null;
  const g = parseDelimited(text, ",");
  if (g.length < 2 || !rectangular(g)) return null;
  return g.every((r) => r.every((f, i) => i === 0 || !/^\s/.test(f))) ? g : null;
}

/** A grid when the clipboard text is clearly tabular, else null (the text pastes as text). */
export function detectGrid(text: string, o: DetectOptions): Grid | null {
  const body = text.replace(/\r\n?/g, "\n");
  if (!body.trim()) return null;
  return tsv(body, o) ?? (o.csv ? csv(body) : null);
}
