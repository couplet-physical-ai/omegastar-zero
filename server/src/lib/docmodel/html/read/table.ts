// Tables: rows from thead/tbody/tfoot or bare; `th` becomes tableHeader; spans are preserved.
// Widths come from `data-colwidth` or the colgroup by row position. Earlier rowspans do not count.
import type { Dom, El } from "../arena.ts";
import { parse as parseStyle } from "../style.ts";
import { floatToU64 } from "../../attrs.ts";
import * as json from "../../json.ts";
import type { Json } from "../../json.ts";
import type { Node } from "../../model.ts";
import { parseF64, parseU64, trim } from "../../rs.ts";
import type { Flow } from "./flow.ts";
import { Origin, block } from "./mod.ts";
import type { Ctx, Reader } from "./mod.ts";
import { dataAttrs } from "./own.ts";

const SECTIONS: readonly string[] = ["thead", "tbody", "tfoot"];
const MAX_COLS = 1000;

export function table(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  const own = el.attr("data-block-id") !== undefined;
  read(r, el, el, Origin.from(own), ctx, flow);
}

/** `div.tableWrapper` (ours and the editor's): its attrs and its `table`, whose cells carry their own widths. */
export function wrapper(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  const t = r.dom.childEls(el.id).find((c) => c.name === "table");
  if (t !== undefined) read(r, t, el, "Ours", ctx, flow);
  else block(r, el, ctx, flow);
}

/** `table`'s rows into a table node with `attrsFrom`'s `data-*`; foreign tables take widths from the colgroup. */
function read(r: Reader, el: El, attrsFrom: El, own: Origin, ctx: Ctx, flow: Flow): void {
  if (!ctx.room(4)) {
    block(r, el, ctx, flow);
    return;
  }
  const dom = r.dom;
  const caption = dom.childEls(el.id).find((c) => c.name === "caption");
  if (caption !== undefined) {
    const blocks = r.blocksOf(caption.id, ctx);
    flow.extend(blocks);
  }
  const widths = own === "Ours" ? [] : colWidths(dom, el);
  const rows: Node[] = [];
  for (const src of rowSources(dom, el)) {
    if (r.exhausted()) break;
    const node = row(r, src, ctx.deeper(1), widths);
    if (node !== undefined) rows.push(node);
  }
  if (rows.length === 0) return;
  const node = r.node("table", dataAttrs(attrsFrom, "table"), rows);
  flow.block(node);
}

type Row = { kind: "Tr"; id: number } | { kind: "Cells"; ids: number[] };

/** The `tr` ids of a table, in order; cells sitting directly in the table or a section form one row each run. */
function rowSources(dom: Dom, t: El): Row[] {
  const out: Row[] = [];
  for (const c of dom.childEls(t.id)) {
    if (SECTIONS.includes(c.name)) {
      for (const s of sectionRows(dom, c)) out.push(s);
    } else {
      pushRowPart(out, c);
    }
  }
  return out;
}

function sectionRows(dom: Dom, section: El): Row[] {
  const out: Row[] = [];
  for (const c of dom.childEls(section.id)) pushRowPart(out, c);
  return out;
}

function pushRowPart(out: Row[], c: El): void {
  if (c.name === "tr") {
    out.push({ kind: "Tr", id: c.id });
  } else if (c.name === "td" || c.name === "th") {
    const last = out[out.length - 1];
    if (last !== undefined && last.kind === "Cells") last.ids.push(c.id);
    else out.push({ kind: "Cells", ids: [c.id] });
  }
}

function row(r: Reader, src: Row, ctx: Ctx, widths: readonly (number | undefined)[]): Node | undefined {
  const dom = r.dom;
  const cells =
    src.kind === "Tr"
      ? dom
          .childEls(src.id)
          .filter((c) => c.name === "td" || c.name === "th")
          .map((c) => c.id)
      : src.ids;
  let col = 0;
  const out: Node[] = [];
  for (const id of cells) {
    const el = dom.el(id);
    if (el === undefined || r.exhausted()) break;
    const node = cell(r, el, ctx, col, widths);
    col += span(node, "colspan");
    out.push(node);
  }
  if (out.length === 0) return undefined;
  return r.node("tableRow", {}, out);
}

/** `n.clamp(1, 1000)` of a u64 attr, else 1. */
function clampSpan(v: Json | undefined): number {
  const n = json.asU64(v);
  return n === undefined ? 1 : Math.min(Math.max(n, 1), 1000);
}

function span(c: Node, key: string): number {
  return clampSpan(json.get(c.attrs, key));
}

function cell(r: Reader, el: El, ctx: Ctx, col: number, widths: readonly (number | undefined)[]): Node {
  const kind = el.name === "th" ? "tableHeader" : "tableCell";
  const attrs = dataAttrs(el, kind);
  for (const key of ["colspan", "rowspan"]) {
    const v = el.attr(key);
    const n = v === undefined ? undefined : parseU64(trim(v));
    if (n !== undefined) json.set(attrs, key, n);
  }
  const colspan = clampSpan(json.get(attrs, "colspan"));
  if (!json.has(attrs, "colwidth")) {
    const w = cellWidths(widths, col, colspan) ?? widthAttr(el, colspan);
    if (w !== undefined) json.set(attrs, "colwidth", w);
  }
  const content = r.blocksOf(el.id, ctx.deeper(2));
  return r.node(kind, attrs, content);
}

function cellWidths(widths: readonly (number | undefined)[], col: number, colspan: number): Json | undefined {
  if (col + colspan > widths.length) return undefined;
  const ws: Json[] = [];
  for (let i = col; i < col + colspan; i++) {
    const w = widths[i];
    if (w === undefined) return undefined;
    ws.push(w);
  }
  return ws;
}

/** Word and older HTML size single cells with `width="312"`. */
function widthAttr(el: El, colspan: number): Json | undefined {
  const w = el.attr("width");
  if (w === undefined) return undefined;
  const px = parseF64(trim(w));
  if (px === undefined || !Number.isFinite(px) || px < 1.0) return undefined;
  return colspan === 1 ? [floatToU64(Math.min(roundHalfAway(px), 10_000.0))] : undefined;
}

/** `f64::round`: halves away from zero. */
function roundHalfAway(x: number): number {
  return x < 0 ? -Math.round(-x) : Math.round(x);
}

/** Column widths in px from `<colgroup><col>` (or bare `<col>`): `data-width`, `width`, or `style="width: Npx"`. */
function colWidths(dom: Dom, t: El): (number | undefined)[] {
  const out: (number | undefined)[] = [];
  for (const c of dom.childEls(t.id)) {
    if (c.name === "colgroup") {
      for (const x of dom.childEls(c.id)) if (x.name === "col") pushCol(out, x);
    } else if (c.name === "col") {
      pushCol(out, c);
    }
  }
  return out;
}

function pushCol(out: (number | undefined)[], col: El): void {
  const s = col.attr("span");
  const parsed = s === undefined ? undefined : parseU64(trim(s));
  const n = Math.min(Math.max(parsed ?? 1, 1), MAX_COLS);
  const width = colWidth(col);
  const times = Math.min(n, Math.max(0, MAX_COLS - out.length));
  for (let i = 0; i < times; i++) out.push(width);
}

function colWidth(col: El): number | undefined {
  let px: number | undefined;
  for (const w of [col.attr("data-width"), col.attr("width")]) {
    if (w === undefined) continue;
    px = parseF64(trim(w));
    if (px !== undefined) break;
  }
  if (px === undefined) {
    const st = col.attr("style");
    px = st === undefined ? undefined : parseStyle(st).width;
  }
  if (px === undefined || !Number.isFinite(px) || px < 1.0) return undefined;
  return floatToU64(Math.min(roundHalfAway(px), 10_000.0));
}
