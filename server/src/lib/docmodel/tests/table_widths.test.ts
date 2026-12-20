// Table widths match the editor's painted result. A `colwidth` of 0 means no width in every writer.
// The editor caps the painted table width at 50,000 px.
import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  type Doc,
  FRAGMENT,
  HtmlOpts,
  Node,
  fromMarkdown,
  nodeFromJson,
  renderHtml,
  repair,
  toHtml,
  toMarkdown,
  validate,
  writeY,
} from "../index.ts";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import { parseU64 } from "../rs.ts";

function doc(tables: Json[]): Doc {
  return validate({ type: "doc", content: tables });
}

function cell(kind: string, colspan: number, colwidth: Json): Json {
  const p = { type: "paragraph", content: [{ type: "text", text: "x" }] };
  return { type: kind, attrs: { colspan, colwidth }, content: [p] };
}

function table(id: string, rows: Json[][]): Json {
  return { type: "table", attrs: { blockId: id }, content: rows.map((r) => ({ type: "tableRow", content: r })) };
}

/** The page through `renderHtml` of a Yjs doc written from `d`. */
function fromYjs(d: Doc, opts: HtmlOpts): string {
  const y = new Y.Doc();
  const frag = y.getXmlFragment(FRAGMENT);
  y.transact(() => writeY(frag, d));
  return renderHtml(frag, opts);
}

/** `(table style, col styles)` of each table in `html`. */
function frames(html: string): [string, string[]][] {
  const tables = /<table style="([^"]*)"><colgroup>([^\n]*?)<\/colgroup>/g;
  const cols = /<col style="([^"]*)">/g;
  return [...html.matchAll(tables)].map((c) => [
    c[1] as string,
    [...(c[2] as string).matchAll(cols)].map((k) => k[1] as string),
  ]);
}

const HIDING = ["width:0", "min-width:0", "display:none", "visibility", "hidden", "collapse"];

const px = (s: string): number | undefined => {
  const v = s.split(":").pop() ?? "";
  return v.endsWith("px") ? parseU64(v.slice(0, -2)) : undefined;
};

/** Every column's painted width in px (a `min-width` column paints its minimum). */
function painted(cols: string[]): number[] {
  return cols.map((c) => {
    const w = px(c);
    if (w === undefined) throw new Error(c);
    return w;
  });
}

function capped(d: Doc): [string, number[]] {
  const html = toHtml(d, HtmlOpts.default());
  const all = frames(html);
  expect(all.length, html).toBe(1);
  const [style, cols] = all[0] as [string, string[]];
  return [style, painted(cols)];
}

const header = (x: Doc): Json | undefined => {
  const t = x.blocks()[0];
  if (t === undefined) return undefined;
  const attrs = t.content[0]?.content[0]?.attrs as JsonObject;
  const v = json.get(attrs, "colwidth");
  if (v === undefined) throw new Error("no colwidth");
  return json.clone(v);
};

describe("table_widths", () => {
  test("colwidth_zero_means_no_width_in_every_writer", () => {
    const some = table("tzero00001", [
      [cell("tableHeader", 2, [0, 120])],
      [cell("tableCell", 1, [0]), cell("tableCell", 1, [120])],
    ]);
    const none = table("tzero00002", [[cell("tableCell", 3, [0, 0, 0])]]);
    const d = doc([some, none]);
    const plain = HtmlOpts.default();
    const page = toHtml(d, { ...HtmlOpts.default(), standalone: true });
    const at = page.indexOf("</style>");
    if (at < 0) throw new Error(`no stylesheet:\n${page}`);
    const sheet = page.slice(0, at);
    const body = page.slice(at + "</style>".length);
    const outputs = [toHtml(d, plain), fromYjs(d, plain), body];
    const expected: [string, string[]][] = [
      ["min-width:168px", ["min-width:48px", "width:120px"]],
      ["min-width:144px", ["min-width:48px", "min-width:48px", "min-width:48px"]],
    ];
    for (const html of outputs) {
      const hit = HIDING.find((h) => html.includes(h));
      expect(hit, `${hit} in\n${html}`).toBeUndefined();
      expect(frames(html), html).toEqual(expected);
    }
    expect(outputs[0], "renderHtml of the Yjs doc is toHtml of the doc").toBe(outputs[1] as string);
    for (const rule of ["col{", "colgroup{", "visibility:", "col[", "td{display", "th{display"]) {
      expect(sheet.includes(rule), `the export sheet hides or sizes columns with \`${rule}\``).toBe(false);
    }
    const md = toMarkdown(d);
    expect(!md.includes("width:") && !md.includes("px"), md).toBe(true);
    const back = fromMarkdown(md);
    expect(json.eq(header(back), [0, 120]), `markdown keeps 0 as no width, never a width:\n${md}`).toBe(true);
  });

  test("table_width_is_capped_like_the_client", () => {
    const merged = table("tcap000001", [[cell("tableCell", 1000, Array<Json>(1000).fill(10_000))]]);
    const cells = table("tcap000002", [Array.from({ length: 1000 }, () => cell("tableCell", 1, [10_000]))]);
    for (const t of [merged, cells]) {
      let n: Node;
      try {
        n = nodeFromJson({ type: "doc", content: [t] });
      } catch {
        n = Node.default();
      }
      const d = repair(n);
      const [style, cols] = capped(d);
      const total = cols.reduce((a, b) => a + b, 0);
      expect(cols.length).toBe(1000);
      expect(total <= 50_000 && cols.every((w) => w >= 48), `total ${total}`).toBe(true);
      expect([style, cols[0]], "floor(10000 * 50000 / 1e7)").toEqual(["width:50000px", 50]);
    }
    const six = doc([table("tcap000003", [[cell("tableCell", 6, Array<Json>(6).fill(10_000))]])]);
    expect(capped(six), "floor(10000 * 50000 / 60000)").toEqual(["width:49998px", Array<number>(6).fill(8333)]);
    const mixedCells = [cell("tableCell", 3, [10_000, 0, 10_000]), cell("tableCell", 4, Array<Json>(4).fill(10_000))];
    const mixed = doc([table("tcap000004", [mixedCells])]);
    const [style, cols] = capped(mixed);
    const big = Math.floor((10_000 * 50_000) / (6 * 10_000 + 48));
    expect([style, cols]).toEqual([`min-width:${6 * big + 48}px`, [big, 48, big, big, big, big, big]]);
  });
});
