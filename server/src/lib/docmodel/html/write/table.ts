// Tables use the editor's `div.tableWrapper` for block id, numbering and layout.
// The first row's `colwidth` values determine the table's colgroup and width.
import * as json from "../../json.ts";
import type { Json } from "../../json.ts";
import type { Node } from "../../model.ts";
import { u64Str } from "./mod.ts";
import type { W } from "./mod.ts";

/** The editor's `CELL_MIN_WIDTH`. */
const MIN_WIDTH = 48n;
/** Maximum number of `<col>` elements; a hostile colspan cannot expand the output beyond this. */
const MAX_COLS = 1000;
/** The editor's `MAX_COLSPAN`. */
const MAX_SPAN = 1000.0;
/** The widest table painted (px), the editor's `MAX_TABLE_WIDTH`: wider stored widths scale down. */
const MAX_TABLE_WIDTH = 50_000n;
const U64_MAX = (1n << 64n) - 1n;

/** Column widths are `u64` in Rust: `bigint` here so sums and scaling stay exact. */
type Col = bigint | undefined;

export function table(w: W, n: Node): void {
  w.raw('<div class="tableWrapper"');
  w.blockId(n);
  w.dataAttrs(n, []);
  const cols = fit(columns(n));
  const fixed = cols.every((c) => c !== undefined);
  const total = sumOf(cols);
  w.raw("><table");
  w.attr("style", `${fixed ? "width" : "min-width"}:${total}px`);
  w.raw("><colgroup>");
  for (const c of cols) {
    w.raw("<col");
    if (c !== undefined) w.attr("style", `width:${max(c, MIN_WIDTH)}px`);
    else w.attr("style", `min-width:${MIN_WIDTH}px`);
    w.raw(">");
  }
  w.raw("</colgroup><tbody>");
  w.children(n);
  w.raw("</tbody></table></div>");
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/** `f as u64`: truncates toward zero, saturates at the `u64` range, NaN gives 0. */
function floatToU64(f: number): bigint {
  if (Number.isNaN(f) || f <= 0) return 0n;
  if (f >= 2 ** 64) return U64_MAX;
  return BigInt(Math.trunc(f));
}

/** Column widths from the first row (`undefined` = no width), at most `MAX_COLS`. */
function columns(n: Node): Col[] {
  const first = n.content[0]?.content ?? [];
  const cols: Col[] = [];
  for (const c of first) {
    const span = Math.min(spanOf(json.get(c.attrs, "colspan")), MAX_COLS - cols.length);
    const widths = json.asArray(json.get(c.attrs, "colwidth"));
    for (let i = 0; i < span; i++) {
      cols.push(widthOf(widths?.[i]));
    }
  }
  return cols;
}

/** The editor's `spanOf`: an integer above 1, at most `MAX_SPAN`; anything else 1. */
function spanOf(v: Json | undefined): number {
  const n = json.asF64(v);
  if (n === undefined || !Number.isInteger(n) || !(n > 1.0)) return 1;
  return Number(floatToU64(Math.min(n, MAX_SPAN)));
}

/** The editor's `widthOf`: a finite number above 0, else no width (0 is a column without one). */
function widthOf(v: Json | undefined): Col {
  const w = json.asF64(v);
  if (w === undefined || !Number.isFinite(w) || !(w > 0.0)) return undefined;
  return floatToU64(w);
}

/** The editor's `sumOf`: each column at least `MIN_WIDTH`, a column without a width exactly that. */
function sumOf(cols: readonly Col[]): bigint {
  let t = 0n;
  for (const c of cols) {
    t += max(c ?? MIN_WIDTH, MIN_WIDTH);
    if (t > U64_MAX) t = U64_MAX;
  }
  return t;
}

/** The editor's `fit`: widths summing past `MAX_TABLE_WIDTH` scale down in proportion, each at least `MIN_WIDTH`. */
function fit(cols: Col[]): Col[] {
  const total = sumOf(cols);
  if (total <= MAX_TABLE_WIDTH) {
    return cols;
  }
  const scale = (w: bigint): bigint => {
    const s = (max(w, MIN_WIDTH) * MAX_TABLE_WIDTH) / total;
    return s > U64_MAX ? U64_MAX : s;
  };
  return cols.map((c) => (c === undefined ? undefined : max(scale(c), MIN_WIDTH)));
}

export function row(w: W, n: Node): void {
  w.raw("<tr>");
  w.children(n);
  w.raw("</tr>");
}

/** `th`/`td` with `colspan`/`rowspan` (when not 1), `data-colwidth` and `data-background`. */
export function cell(w: W, n: Node, tag: string): void {
  w.raw("<");
  w.raw(tag);
  for (const key of ["colspan", "rowspan"]) {
    const v = json.asU64(json.get(n.attrs, key));
    if (v !== undefined && v !== 1) {
      w.attr(key, u64Str(v));
    }
  }
  w.dataAttrs(n, ["colspan", "rowspan"]);
  w.raw(">");
  w.children(n);
  w.raw("</");
  w.raw(tag);
  w.raw(">");
}
