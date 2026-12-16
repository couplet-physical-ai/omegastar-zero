// Spreadsheet clipboard → a schema `table` node: Excel, Google Sheets, Numbers and Word HTML (one lone table),
// or TSV/CSV text. Keeps text, bold/italic/strike/underline, links, line breaks, merged cells and fills (as tokens).
import { DOMParser as PMDOMParser, Fragment, type Node as PMNode, type NodeType, type Schema } from "@tiptap/pm/model";
import type { ColorToken } from "../../../../schema/types";
import { colorInBackground, nearestToken, parseCssColor } from "./color";
import { detectGrid, type Grid } from "./delimited";
import { isNotText } from "../../paste/lazy";
import { htmlTrim, linkAllowed } from "../../../../schema/url";

type ClassRules = Map<string, string>;

const DROP = new Set(["STYLE", "SCRIPT", "META", "LINK", "TITLE", "IMG", "svg", "OBJECT", "IFRAME", "TEMPLATE", "TABLE"]);
const KEEP_TAGS = new Set(["P", "DIV", "BR", "B", "STRONG", "I", "EM", "U", "S", "STRIKE", "DEL", "SUB", "SUP", "A", "CODE", "UL", "OL", "LI"]);
const KEEP_STYLE = ["font-weight", "font-style", "text-decoration", "text-decoration-line"];

/** `.xl65 {font-weight:700; background:#FFFF00}` rules from every <style> block, by class name. */
export function classRules(doc: Document): ClassRules {
  const out: ClassRules = new Map();
  for (const s of doc.querySelectorAll("style")) {
    const css = (s.textContent ?? "").replace(/<!--|-->/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      for (const sel of m[1]!.split(",")) {
        const cls = /^\s*[a-z]*\.([\w-]+)\s*$/i.exec(sel)?.[1];
        if (cls) out.set(cls, `${out.get(cls) ?? ""};${m[2]}`);
      }
    }
  }
  return out;
}

/** Declarations that apply to an element: its classes' rules, then its inline style. */
export function styleOf(el: Element, rules: ClassRules): Map<string, string> {
  const decls = new Map<string, string>();
  const parts = [...el.classList].map((c) => rules.get(c) ?? "");
  parts.push(el.getAttribute("style") ?? "");
  for (const part of parts) {
    for (const d of part.split(";")) {
      const i = d.indexOf(":");
      if (i > 0) decls.set(d.slice(0, i).trim().toLowerCase(), d.slice(i + 1).trim());
    }
  }
  return decls;
}

const isHidden = (s: Map<string, string>) => /none/i.test(s.get("display") ?? "") || /hidden|collapse/i.test(s.get("visibility") ?? "");
const isBold = (s: Map<string, string>) => /^(bold(er)?|[6-9]\d\d)$/i.test(s.get("font-weight") ?? "");

function cellBackground(el: Element, s: Map<string, string>): ColorToken | null {
  const bg = s.get("background-color") ?? s.get("background") ?? el.getAttribute("bgcolor") ?? "";
  return nearestToken(parseCssColor(bg) ?? colorInBackground(bg));
}

function keptStyle(s: Map<string, string>, inLink: boolean): string {
  return KEEP_STYLE.filter((k) => s.has(k) && !(inLink && k.startsWith("text-decoration")))
    .map((k) => `${k}: ${s.get(k)}`)
    .join("; ");
}

/** A clean copy of `el`'s children: only marks-relevant styles, links and structure survive. */
function sanitizeInto(target: Element, el: Element, rules: ClassRules, inLink: boolean): void {
  for (const child of el.childNodes) {
    if (child.nodeType === 3) target.append(child.textContent ?? "");
    else if (child.nodeType === 1) {
      const copy = cleanElement(target.ownerDocument, child as Element, rules, inLink);
      if (copy) target.append(copy);
    }
  }
}

/** A link's href only when the link rule allows it (trimmed as an HTML reader does): otherwise its text stays. */
function copyHref(src: Element, copy: Element): void {
  const href = src.tagName === "A" ? htmlTrim(src.getAttribute("href") ?? "") : "";
  if (href && linkAllowed(href)) copy.setAttribute("href", href);
}

function cleanElement(doc: Document, src: Element, rules: ClassRules, inLink: boolean): Element | null {
  const s = styleOf(src, rules);
  if (DROP.has(src.tagName) || isHidden(s) || isNotText(src)) return null;
  const copy = doc.createElement(KEEP_TAGS.has(src.tagName) ? src.tagName : "span");
  const link = src.tagName === "A";
  copyHref(src, copy);
  const style = keptStyle(s, inLink || link);
  if (style) copy.setAttribute("style", style);
  sanitizeInto(copy, src, rules, inLink || link);
  return copy;
}

interface CellOpts {
  type: NodeType;
  rules: ClassRules;
  /** Drop the cell's own bold (it became a header cell, which is already strong). */
  dropBold: boolean;
}

const blank = (n: PMNode) => !n.textContent.replace(/[\s\u00a0]/g, "") && !hasInlineAtoms(n);

function hasInlineAtoms(n: PMNode): boolean {
  let found = false;
  n.descendants((d) => {
    if (d.isInline && !d.isText && d.type.name !== "hardBreak") found = true;
    return !found;
  });
  return found;
}

function cellNode(td: HTMLTableCellElement, o: CellOpts, parser: PMDOMParser): PMNode {
  const s = styleOf(td, o.rules);
  const attrs = { colspan: Math.max(1, td.colSpan || 1), rowspan: Math.max(1, td.rowSpan || 1), background: cellBackground(td, s) };
  const box = td.ownerDocument.createElement("div");
  const p = td.ownerDocument.createElement("p");
  const wrap = td.ownerDocument.createElement("span");
  const style = keptStyle(o.dropBold ? new Map([...s].filter(([k]) => k !== "font-weight")) : s, !!td.querySelector("a[href]"));
  if (style) wrap.setAttribute("style", style);
  sanitizeInto(wrap, td, o.rules, false);
  p.append(wrap);
  box.append(p);
  const node = parser.parse(box, { topNode: o.type.create(attrs) });
  return blank(node) ? o.type.createAndFill(attrs)! : node;
}

function visibleRows(table: HTMLTableElement, rules: ClassRules): HTMLTableCellElement[][] {
  const rows: HTMLTableCellElement[][] = [];
  for (const tr of table.rows) {
    if (isHidden(styleOf(tr, rules))) continue;
    const cells = [...tr.cells].filter((c) => !isHidden(styleOf(c, rules)));
    if (cells.length) rows.push(cells);
  }
  return rows;
}

/** The only table in the clipboard HTML (ignoring styles and whitespace), or null for mixed content. */
export function loneTable(doc: Document): HTMLTableElement | null {
  const tables = [...doc.querySelectorAll("table")].filter((t) => !t.parentElement?.closest("table"));
  if (tables.length !== 1) return null;
  for (const s of doc.body.querySelectorAll("style, script, template")) s.remove();
  const squash = (s: string | null) => (s ?? "").replace(/[\s\u00a0]/g, "");
  return squash(doc.body.textContent) === squash(tables[0]!.textContent) ? tables[0]! : null;
}

/** A schema `table` from spreadsheet HTML, or null (not a lone table, or ProseMirror's own clipboard). */
export function tableFromHtml(html: string, schema: Schema): PMNode | null {
  if (!/<table[\s>]/i.test(html) || /data-pm-slice/.test(html)) return null;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const rules = classRules(doc);
  const table = loneTable(doc);
  if (!table) return null;
  const rows = visibleRows(table, rules);
  if (!rows.length) return null;
  const headRow = rows.length > 1 && rows[0]!.every((c) => c.tagName === "TH" || isBold(styleOf(c, rules)));
  const parser = PMDOMParser.fromSchema(schema);
  const out = rows.map((cells, r) =>
    schema.nodes.tableRow!.create(
      null,
      cells.map((td) => {
        const header = td.tagName === "TH" || (r === 0 && headRow);
        return cellNode(td, { type: (header ? schema.nodes.tableHeader : schema.nodes.tableCell)!, rules, dropBold: header }, parser);
      }),
    ),
  );
  return schema.nodes.table!.create(null, out);
}

function textCell(schema: Schema, text: string): PMNode {
  const lines = text.split(/\r?\n/);
  const inline: PMNode[] = [];
  lines.forEach((line, i) => {
    if (i) inline.push(schema.nodes.hardBreak!.create());
    if (line) inline.push(schema.text(line));
  });
  return schema.nodes.tableCell!.create(null, schema.nodes.paragraph!.create(null, Fragment.from(inline)));
}

/** A plain table (no header row: the toolbar toggles it) from TSV/CSV rows. */
export function tableFromGrid(grid: Grid, schema: Schema): PMNode {
  const rows = grid.map((r) => schema.nodes.tableRow!.create(null, r.map((f) => textCell(schema, f))));
  return schema.nodes.table!.create(null, rows);
}

export interface ClipboardIn {
  html: string;
  text: string;
  inTable: boolean;
}

/** The table a paste should produce, or null to let other handlers paste it. */
export function clipboardTable({ html, text, inTable }: ClipboardIn, schema: Schema): PMNode | null {
  const fromHtml = html ? tableFromHtml(html, schema) : null;
  if (fromHtml) return fromHtml;
  if (html && /<table[\s>]/i.test(html)) return null;
  const grid = detectGrid(text, { inTable, csv: !html });
  return grid ? tableFromGrid(grid, schema) : null;
}

/** True for a 1×1 table without spans: paste its content inline instead of a table. */
export const singleCell = (t: PMNode) => t.childCount === 1 && t.firstChild!.childCount === 1 && t.firstChild!.firstChild!.attrs.colspan === 1;
