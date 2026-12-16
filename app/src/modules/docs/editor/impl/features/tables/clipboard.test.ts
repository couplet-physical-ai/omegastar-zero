// @vitest-environment jsdom
import "../../../testing/setup";
import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { buildExtensions } from "../../extensions";
import { clipboardTable, singleCell, tableFromHtml } from "./clipboard";
import { nearestToken, parseCssColor } from "./color";
import { detectGrid, parseDelimited } from "./delimited";
import excelHtml from "./fixtures/excel.html?raw";
import sheetsHtml from "./fixtures/gsheets.html?raw";

const schema = getSchema(buildExtensions());
const FIXTURES: Record<string, string> = { "excel.html": excelHtml, "gsheets.html": sheetsHtml };
const fixture = (name: string) => FIXTURES[name];

type Cell = { type: string; span?: string; bg?: string | null; text: string };

/** A compact view of a table: per row, each cell's type, spans, background and marked-up text. */
function shape(t: PMNode): Cell[][] {
  const rows: Cell[][] = [];
  t.forEach((row) => {
    const cells: Cell[] = [];
    row.forEach((c) => {
      const span = c.attrs.colspan > 1 || c.attrs.rowspan > 1 ? `${c.attrs.colspan}x${c.attrs.rowspan}` : undefined;
      cells.push({ type: c.type.name, ...(span ? { span } : {}), bg: c.attrs.background, text: marked(c) });
    });
    rows.push(cells);
  });
  return rows;
}

function marked(cell: PMNode): string {
  let out = "";
  cell.descendants((n) => {
    if (n.type.name === "hardBreak") out += "⏎";
    if (!n.isText) return true;
    const names = n.marks.map((m) => (m.type.name === "link" ? `link(${m.attrs.href})` : m.type.name));
    out += names.length ? `[${names.join(",")}:${n.text}]` : n.text;
    return false;
  });
  return out;
}

describe("spreadsheet HTML → table", () => {
  it("parses Excel: class styles, header row, fills, links, line breaks, spans, hidden rows", () => {
    const t = tableFromHtml(fixture("excel.html")!, schema)!;
    t.check();
    expect(shape(t)).toEqual([
      [
        { type: "tableHeader", bg: "blue", text: "Item" },
        { type: "tableHeader", bg: "blue", text: "Qty" },
        { type: "tableHeader", bg: "blue", text: "Due" },
        { type: "tableHeader", bg: "blue", text: "Link" },
      ],
      [
        { type: "tableCell", bg: "yellow", text: "Bolts" },
        { type: "tableCell", bg: null, text: "1,200" },
        { type: "tableCell", bg: null, text: "11/13/2026" },
        { type: "tableCell", bg: null, text: "[link(https://example.com/parts):parts]" },
      ],
      [
        { type: "tableCell", bg: "green", text: "[italic:Nuts]⏎[italic:M8]" },
        { type: "tableCell", span: "2x1", bg: null, text: "merged [bold:bold] tail" },
        { type: "tableCell", span: "1x2", bg: null, text: "" },
      ],
      [
        { type: "tableCell", bg: null, text: "Washers" },
        { type: "tableCell", bg: null, text: "40" },
        { type: "tableCell", bg: null, text: "" },
      ],
    ]);
  });

  it("parses Google Sheets: bold first row becomes the header, inline styles, white fill is none", () => {
    const t = tableFromHtml(fixture("gsheets.html")!, schema)!;
    t.check();
    expect(shape(t)).toEqual([
      [
        { type: "tableHeader", bg: "blue", text: "Site" },
        { type: "tableHeader", bg: "blue", text: "MWh" },
        { type: "tableHeader", bg: "blue", text: "Status" },
      ],
      [
        { type: "tableCell", bg: null, text: "Phoenix" },
        { type: "tableCell", bg: null, text: "12.5" },
        { type: "tableCell", bg: "red", text: "Blocked" },
      ],
      [
        { type: "tableCell", bg: null, text: "[italic:Austin] [link(https://maps.example.com/austin):map]" },
        { type: "tableCell", bg: null, text: "3" },
        { type: "tableCell", bg: "green", text: "Live" },
      ],
      [
        { type: "tableCell", span: "2x1", bg: null, text: "Total⏎(all sites)" },
        { type: "tableCell", bg: null, text: "[strike:n/a]" },
      ],
    ]);
  });

  it("refuses mixed content, ProseMirror's own clipboard and HTML without a table", () => {
    expect(tableFromHtml("<p>Intro</p><table><tr><td>a</td><td>b</td></tr></table>", schema)).toBeNull();
    expect(tableFromHtml('<table data-pm-slice="1 1 []"><tr><td>a</td></tr></table>', schema)).toBeNull();
    expect(tableFromHtml("<p>just text</p>", schema)).toBeNull();
  });

  it("keeps <th> header cells from web tables and drops scripts and images", () => {
    const t = tableFromHtml('<div><table><tr><th>A</th><th>B</th></tr><tr><td>1<script>x()</script></td><td><img src="x.png">2</td></tr></table></div>', schema)!;
    expect(shape(t).map((r) => r.map((c) => `${c.type}:${c.text}`))).toEqual([
      ["tableHeader:A", "tableHeader:B"],
      ["tableCell:1", "tableCell:2"],
    ]);
  });

  it("treats a single copied cell as inline content", () => {
    const t = tableFromHtml("<table><tr><td><b>one</b></td></tr></table>", schema)!;
    expect(singleCell(t)).toBe(true);
  });
});

describe("TSV / CSV text → table", () => {
  it("parses quoted fields with tabs, newlines and doubled quotes", () => {
    expect(parseDelimited('a\t"b\tc"\n"line 1\nline 2"\t"say ""hi"""\n', "\t")).toEqual([
      ["a", "b\tc"],
      ["line 1\nline 2", 'say "hi"'],
    ]);
  });

  it("detects TSV (Excel/Sheets plain text) and builds a plain table with line breaks", () => {
    const t = clipboardTable({ html: "", text: "Name\tQty\nBolts\t12\n\"Nuts\nM8\"\t3\n", inTable: false }, schema)!;
    expect(shape(t).map((r) => r.map((c) => c.text))).toEqual([
      ["Name", "Qty"],
      ["Bolts", "12"],
      ["Nuts⏎M8", "3"],
    ]);
    expect(t.firstChild!.firstChild!.type.name).toBe("tableCell");
  });

  it("accepts strict CSV only without HTML, and never prose", () => {
    expect(detectGrid("id,name,qty\n1,Bolt,12\n2,Nut,3", { inTable: false, csv: true })).toHaveLength(3);
    expect(detectGrid("Hello, world\nGoodbye, moon", { inTable: false, csv: true })).toBeNull();
    expect(detectGrid("id,name\n1,Bolt", { inTable: false, csv: false })).toBeNull();
  });

  it("needs two rows outside a table, one row inside, and refuses indented code", () => {
    expect(detectGrid("a\tb\tc", { inTable: false, csv: true })).toBeNull();
    expect(detectGrid("a\tb\tc", { inTable: true, csv: true })).toEqual([["a", "b", "c"]]);
    expect(detectGrid("\tfoo()\n\tbar()", { inTable: false, csv: true })).toBeNull();
    expect(detectGrid("a\tb\nc", { inTable: false, csv: true })).toBeNull();
  });

  it("ignores text when the HTML holds a table it would not take (mixed content)", () => {
    const html = "<p>x</p><table><tr><td>a</td><td>b</td></tr></table>";
    expect(clipboardTable({ html, text: "a\tb\nc\td", inTable: false }, schema)).toBeNull();
  });
});

describe("pasted colours → tokens", () => {
  it("maps common spreadsheet fills to the nearest token", () => {
    const token = (c: string) => nearestToken(parseCssColor(c));
    expect(["#FFFF00", "#ED7D31", "#C6EFCE", "#4472C4", "#7030A0", "#FFC7CE", "#00FFFF", "#D9D9D9", "#FF00FF"].map(token)).toEqual([
      "yellow", "orange", "green", "blue", "purple", "red", "teal", "gray", "pink",
    ]);
    expect([token("#FFFFFF"), token("transparent"), token("rgba(255,0,0,0)")]).toEqual([null, null, null]);
  });
});
