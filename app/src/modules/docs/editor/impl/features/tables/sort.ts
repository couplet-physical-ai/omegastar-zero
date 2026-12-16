// Sort a table's body rows by one column: header rows stay on top, numbers and dates sort as values,
// text sorts naturally ("item 2" before "item 10"), empty cells go last, ties keep their order.
import type { Node as PMNode } from "@tiptap/pm/model";
import { TableMap, rowIsHeader } from "@tiptap/pm/tables";

export type SortDir = "asc" | "desc";
export type Kind = "number" | "date" | "text";

const LEAF_TEXT: Record<string, (n: PMNode) => string> = {
  date: (n) => String(n.attrs.date ?? ""),
  status: (n) => String(n.attrs.text ?? ""),
  mention: (n) => String(n.attrs.label ?? ""),
  entityLink: (n) => String(n.attrs.label ?? n.attrs.id ?? ""),
  emoji: (n) => String(n.attrs.char ?? ""),
};

/** The sort key of a cell: its text, with inline atoms (dates, status, mentions) read from their attrs. */
export const cellKey = (cell: PMNode): string =>
  cell.textBetween(0, cell.content.size, " ", (n) => LEAF_TEXT[n.type.name]?.(n) ?? "").replace(/\s+/g, " ").trim();

const NUM = /^[(\-+−]?\s*[$€£¥]?\s*[\d.,\s']+\s*%?\s*\)?$/;

/** "1,234.5", "1.234,5", "$12", "−3", "(40)", "12%" → numbers; null when the text is not a plain number. */
export function parseNumber(s: string): number | null {
  if (!NUM.test(s) || !/\d/.test(s)) return null;
  const negative = /^[(\-−]/.test(s);
  const digits = s.replace(/[^\d.,]/g, "");
  const dot = digits.indexOf(".");
  const euro = /,\d{1,2}$/.test(digits) && (dot === -1 || dot < digits.indexOf(","));
  const n = Number(euro ? digits.replace(/\./g, "").replace(",", ".") : digits.replace(/,/g, ""));
  return Number.isFinite(n) ? (negative ? -n : n) : null;
}

const ISO = /^\d{4}-\d{1,2}-\d{1,2}(?:[ T]\d{1,2}:\d{2}.*)?$/;
const SLASH = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})$/;
const WORDY = [/^[a-z]{3,9}\.? \d{1,2},? \d{4}$/i, /^\d{1,2} [a-z]{3,9}\.?,? \d{4}$/i];

function slashDate(m: RegExpExecArray, dayFirst: boolean): number | null {
  const [a, b, y] = [Number(m[1]), Number(m[3]), Number(m[4])];
  const [month, day] = dayFirst ? [b, a] : [a, b];
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return new Date(y < 100 ? 2000 + y : y, month - 1, day).getTime();
}

/** Milliseconds for date-looking text (ISO, m/d/y or d/m/y, "Nov 13, 2026", "13 Nov 2026"), else null. */
export function parseDate(s: string, dayFirst = false): number | null {
  const slash = SLASH.exec(s);
  if (slash) return slashDate(slash, dayFirst);
  if (!ISO.test(s) && !WORDY.some((re) => re.test(s))) return null;
  const t = Date.parse(/^\d{4}-\d{1,2}-\d{1,2}$/.test(s) ? `${s}T00:00:00` : s);
  return Number.isNaN(t) ? null : t;
}

/** d/m/y when any slash date's first part cannot be a month. */
const dayFirstOf = (keys: string[]) => keys.some((k) => Number(SLASH.exec(k)?.[1] ?? 0) > 12);

function kindOf(keys: string[]): Kind {
  const filled = keys.filter(Boolean);
  if (!filled.length) return "text";
  if (filled.every((k) => parseNumber(k) !== null)) return "number";
  const dayFirst = dayFirstOf(filled);
  if (filled.every((k) => parseDate(k, dayFirst) !== null)) return "date";
  return "text";
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function comparator(kind: Kind, keys: string[]): (a: string, b: string) => number {
  if (kind === "number") return (a, b) => parseNumber(a)! - parseNumber(b)!;
  const dayFirst = dayFirstOf(keys);
  if (kind === "date") return (a, b) => parseDate(a, dayFirst)! - parseDate(b, dayFirst)!;
  return (a, b) => collator.compare(a, b);
}

/** The keys sorted (as indexes) — empty keys last in both directions; equal keys keep input order. */
export function sortOrder(keys: string[], dir: SortDir): number[] {
  const cmp = comparator(kindOf(keys), keys);
  const sign = dir === "asc" ? 1 : -1;
  return keys
    .map((k, i) => ({ k, i }))
    .toSorted((a, b) => {
      if (!a.k || !b.k) return (a.k ? 0 : 1) - (b.k ? 0 : 1) || a.i - b.i;
      return sign * cmp(a.k, b.k) || a.i - b.i;
    })
    .map((x) => x.i);
}

/** Leading rows made only of header cells (they stay put). */
export function headerRowCount(table: PMNode, map = TableMap.get(table)): number {
  let n = 0;
  while (n < map.height && rowIsHeader(map, table, n)) n += 1;
  return n;
}

const hasRowspan = (table: PMNode) => {
  let found = false;
  table.descendants((n) => {
    if (n.attrs.rowspan > 1) found = true;
    return !found && n.type.spec.tableRole !== "cell" && n.type.spec.tableRole !== "header_cell";
  });
  return found;
};

/** Why the table cannot be sorted, or null when it can. */
export function sortBlocker(table: PMNode): string | null {
  if (hasRowspan(table)) return "Unmerge cells that span rows to sort";
  return headerRowCount(table) >= table.childCount - 1 ? "Needs at least two body rows" : null;
}

/** What the body of one column holds (labels the sort menu: 1 → 9, oldest first, A → Z). */
export function columnKind(table: PMNode, col: number): Kind {
  const map = TableMap.get(table);
  const head = headerRowCount(table, map);
  const keys: string[] = [];
  for (let r = head; r < map.height; r += 1) keys.push(cellKey(table.nodeAt(map.map[r * map.width + col]!)!));
  return kindOf(keys);
}

/** The table's rows in sorted order (header rows first), or null when it cannot be sorted. */
export function sortedRows(table: PMNode, col: number, dir: SortDir): PMNode[] | null {
  if (sortBlocker(table)) return null;
  const map = TableMap.get(table);
  const head = headerRowCount(table, map);
  const rows: PMNode[] = [];
  table.forEach((r) => rows.push(r));
  const body = rows.slice(head);
  const keys = body.map((_, i) => cellKey(table.nodeAt(map.map[(head + i) * map.width + col]!)!));
  return [...rows.slice(0, head), ...sortOrder(keys, dir).map((i) => body[i]!)];
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
