// pulldown-cmark pads pipe-table rows to the delimiter row's width.
// A few kilobytes can request millions of cells, so this textual pass runs first.
// It turns too-wide or too-long pipe tables into text.
//
// Port note: offsets here are UTF-16 units (they only splice the same string; every prefix measured is ASCII).
import { trim, trimEnd } from "../../rs.ts";
import { MAX_NODES } from "../../limits.ts";
import { containerPrefix, splitInclusive } from "./rewrite.ts";

/** Widest pipe table (as the HTML reader); the writer uses a `::table` directive beyond it. */
export const MAX_COLS = 1000;
/** Cells (padded ones included) all pipe tables of a page may have: a valid page holds fewer (2+ nodes a cell). */
const CELL_BUDGET = Math.floor(MAX_NODES / 2);

/** `text` with too-wide or too-long pipe tables defused; `undefined` when nothing had to change. */
export function tables(text: string): string | undefined {
  const g = new Guard();
  let at = 0;
  for (const line of splitInclusive(text)) {
    g.line(line.endsWith("\n") ? line.slice(0, -1) : line, at);
    at += line.length;
  }
  return g.edits.length > 0 ? splice(text, g.edits) : undefined;
}

class Guard {
  left = CELL_BUDGET;
  /** Columns of the table whose rows are being counted. */
  open: number | undefined = undefined;
  /** (offset, text to insert), in order. */
  edits: [number, string][] = [];

  line(body: string, at: number): void {
    const [plen] = containerPrefix(body);
    const content = body.slice(plen);
    if (this.open !== undefined) {
      this.row(body, content, this.open, at);
      return;
    }
    const cols = delimiterCols(content);
    if (cols === undefined) return;
    if (cols > MAX_COLS || this.left < 2 * cols) {
      this.edits.push([at + plen, "\\"]);
      return;
    }
    this.left -= 2 * cols;
    this.open = cols;
  }

  /** A line after a delimiter row: a row while it is not blank (counting more is safe, it only cuts earlier). */
  row(body: string, content: string, cols: number, at: number): void {
    if (trim(content) === "") {
      this.open = undefined;
    } else if (this.left < cols) {
      this.edits.push([at, `${quotePrefix(body)}\n`]);
      this.open = undefined;
    } else {
      this.left -= cols;
    }
  }
}

/** The blockquote markers a line starts with, so an inserted blank line stays inside the quote. */
function quotePrefix(body: string): string {
  let lead = 0;
  while (lead < body.length) {
    const c = body.charCodeAt(lead);
    if (c !== 0x20 && c !== 0x09 && c !== 0x3e) break;
    lead++;
  }
  const i = body.slice(0, lead).lastIndexOf(">");
  return body.slice(0, i < 0 ? 0 : i + 1);
}

/** Columns of a GFM delimiter row (`| --- | :-: |`), as pulldown-cmark's `scan_table_head` counts them. */
function delimiterCols(content: string): number | undefined {
  let b = trimEnd(content);
  if (b.startsWith("|")) b = b.slice(1);
  let cols = 0;
  let hyphen = false;
  for (let i = 0; i < b.length; i++) {
    const c = b.charCodeAt(i);
    if (c === 0x2d) hyphen = true;
    else if (c === 0x20 || c === 0x3a) {
      // ' ' or ':'
    } else if (c === 0x7c && hyphen) {
      cols++;
      hyphen = false;
    } else {
      return undefined;
    }
  }
  const piped = content.includes("|");
  const total = cols + (hyphen ? 1 : 0);
  return piped && total > 0 ? total : undefined;
}

function splice(text: string, edits: [number, string][]): string {
  const out: string[] = [];
  let last = 0;
  for (const [at, s] of edits) {
    out.push(text.slice(last, at), s);
    last = at;
  }
  out.push(text.slice(last));
  return out.join("");
}
