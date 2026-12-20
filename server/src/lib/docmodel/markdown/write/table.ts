// Tables: GFM pipes when every cell is one plain paragraph, else a `:::table` of `::tr` rows and cell containers.
import * as json from "../../json.ts";
import type { Node } from "../../model.ts";
import type { PageTitle } from "../mod.ts";
import { MAX_COLS } from "../scan/mod.ts";
import { Ctx, lines } from "./inline.ts";
import type { Fence } from "./inline.ts";

/**
 * True when a GFM pipe table loses only cell paragraph ids. The reader treats tables wider than `MAX_COLS` as text.
 */
export function simple(t: Node): boolean {
  const width = t.content[0]?.content.length ?? 0;
  if (width > MAX_COLS) return false;
  const rowsOk = t.content.every(
    (row, r) => row.content.length === width && row.content.every((c) => plainCell(c, HeadCell.from(r === 0))),
  );
  if (!(width > 0 && rowsOk)) return false;
  for (let col = 0; col < width; col++) if (!aligned(t, col)) return false;
  return true;
}

/** A table cell's kind. */
type HeadCell = "Header" | "Data";
const HeadCell = {
  Header: "Header",
  Data: "Data",
  from(b: boolean): HeadCell {
    return b ? "Header" : "Data";
  },
} as const;

function plainCell(c: Node, head: HeadCell): boolean {
  const kindOk = c.type === (head === HeadCell.Header ? "tableHeader" : "tableCell");
  const one = (k: string): boolean => (json.asU64(json.get(c.attrs, k)) ?? 1) === 1;
  const none = (k: string): boolean => {
    const v = json.get(c.attrs, k);
    return v === undefined || v === null;
  };
  const attrsOk = one("colspan") && one("rowspan") && none("colwidth") && none("background");
  const p = c.content[0];
  const paraOk =
    c.content.length === 1 &&
    p !== undefined &&
    p.type === "paragraph" &&
    (json.asU64(json.get(p.attrs, "indent")) ?? 0) === 0;
  return kindOk && attrsOk && paraOk && alignOf(c) !== "justify";
}

function alignOf(c: Node): string | undefined {
  return c.content[0]?.attrStr("textAlign");
}

function aligned(t: Node, col: number): boolean {
  const cellAlign = (r: Node | undefined): string | undefined => {
    const c = r?.content[col];
    return c === undefined ? undefined : alignOf(c);
  };
  const first = cellAlign(t.content[0]);
  return t.content.every((r) => cellAlign(r) === first);
}

/** The pipe table lines. */
export function gfm(t: Node, pageTitle: PageTitle | undefined, fenced: Fence): string[] {
  const rowLine = (row: Node): string => `| ${row.content.map((c) => cell(c, pageTitle, fenced)).join(" | ")} |`;
  const out: string[] = [];
  const head = t.content[0];
  if (head === undefined) return out;
  out.push(rowLine(head));
  const delims = head.content.map((c) => delim(alignOf(c)));
  out.push(`| ${delims.join(" | ")} |`);
  for (let i = 1; i < t.content.length; i++) out.push(rowLine(t.content[i] as Node));
  return out;
}

function delim(align: string | undefined): string {
  switch (align) {
    case "left":
      return ":--";
    case "center":
      return ":-:";
    case "right":
      return "--:";
    default:
      return "---";
  }
}

function cell(c: Node, pageTitle: PageTitle | undefined, fenced: Fence): string {
  const content = c.content[0]?.content ?? [];
  return lines(content, Ctx.Cell, pageTitle, fenced).join("").replaceAll("|", "\\|");
}
