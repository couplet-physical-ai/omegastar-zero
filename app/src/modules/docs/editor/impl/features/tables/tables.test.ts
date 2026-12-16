// @vitest-environment jsdom
import "../../../testing/setup";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { UndoRedo } from "@tiptap/extensions";
import { TextSelection } from "@tiptap/pm/state";
import { closeHistory } from "@tiptap/pm/history";
import { CellSelection, TableMap } from "@tiptap/pm/tables";
import type { Node as PMNode } from "@tiptap/pm/model";
import { buildExtensions } from "../../extensions";
import { TableTools, tableIsInnermost } from "./extension";
import { busOf } from "./bus";
import { handleTablePaste, loadClipboard } from "./paste";
import { cellKey, parseDate, parseNumber, sortOrder } from "./sort";
import sheetsHtml from "./fixtures/gsheets.html?raw";

const editors: Editor[] = [];
afterEach(() => editors.splice(0).forEach((e) => e.destroy()));

function make(content: JSONContent): Editor {
  const e = new Editor({ element: document.createElement("div"), extensions: [...buildExtensions(), TableTools, UndoRedo], content });
  editors.push(e);
  return e;
}

const p = (text = "") => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] });
const cell = (text: string, type = "tableCell") => ({ type, content: [p(text)] });
const row = (texts: string[], type?: string) => ({ type: "tableRow", content: texts.map((t) => cell(t, type)) });
const table = (rows: string[][], header = true) => ({
  type: "table",
  content: rows.map((r, i) => row(r, header && i === 0 ? "tableHeader" : "tableCell")),
});
const doc = (...blocks: unknown[]) => ({ type: "doc", content: blocks }) as JSONContent;

const firstTable = (e: Editor): { node: PMNode; pos: number } => {
  let found: { node: PMNode; pos: number } | null = null;
  e.state.doc.descendants((n, pos) => {
    if (!found && n.type.name === "table") found = { node: n, pos };
    return !found;
  });
  return found!;
};

const grid = (e: Editor) => {
  const out: string[][] = [];
  firstTable(e).node.forEach((r) => {
    const cells: string[] = [];
    r.forEach((c) => cells.push(c.textContent));
    out.push(cells);
  });
  return out;
};

/** Caret into the cell at (row, col) of the first table. */
function caret(e: Editor, r: number, c: number) {
  const { node, pos } = firstTable(e);
  const map = TableMap.get(node);
  const at = pos + 1 + map.map[r * map.width + c]! + 2;
  e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, at)));
}

function paste(e: Editor, data: Record<string, string>) {
  const event = { clipboardData: { getData: (t: string) => data[t] ?? "" } } as unknown as ClipboardEvent;
  return handleTablePaste(e.view, event);
}

describe("osInsertTable", () => {
  it("replaces an empty paragraph with a 3×3 table with a header row and puts the caret in it", () => {
    const e = make(doc(p("Intro"), p()));
    e.commands.setTextSelection(e.state.doc.content.size - 1);
    expect(e.commands.osInsertTable({ rows: 3, cols: 3 })).toBe(true);
    expect(e.state.doc.child(1).type.name).toBe("table");
    expect(grid(e)).toEqual([["", "", ""], ["", "", ""], ["", "", ""]]);
    expect(e.state.doc.child(1).firstChild!.firstChild!.type.name).toBe("tableHeader");
    expect(e.state.selection.$from.node(-1).type.name).toBe("tableHeader");
    e.state.doc.check();
  });

  it("without a size opens the picker (anchored to the caret) and refuses nested tables", () => {
    const e = make(doc(p("x")));
    expect(e.commands.osInsertTable()).toBe(true);
    expect(busOf(e).picker).toEqual({ anchor: null, header: true });
    e.commands.osInsertTable({ rows: 2, cols: 2, header: false });
    expect(firstTable(e).node.firstChild!.firstChild!.type.name).toBe("tableCell");
    expect(e.can().osInsertTable({ rows: 2, cols: 2 })).toBe(false);
  });
});

describe("sort", () => {
  it("sorts numbers as values, keeps the header row, puts empty cells last, and undoes in one step", () => {
    const rows = [["Item", "Qty"], ["a", "10"], ["b", ""], ["c", "9"], ["d", "1,200"], ["e", "-3"]];
    const e = make(doc(table(rows)));
    caret(e, 1, 1);
    expect(e.commands.osTableSort("asc")).toBe(true);
    expect(grid(e).map((r) => r[0])).toEqual(["Item", "e", "c", "a", "d", "b"]);
    e.view.dispatch(closeHistory(e.state.tr));
    e.commands.osTableSort("desc");
    expect(grid(e).map((r) => r[0])).toEqual(["Item", "d", "a", "c", "e", "b"]);
    e.commands.undo();
    expect(grid(e).map((r) => r[0])).toEqual(["Item", "e", "c", "a", "d", "b"]);
    e.commands.undo();
    expect(grid(e)).toEqual(rows);
  });

  it("is stable for equal keys and sorts text naturally", () => {
    const e = make(doc(table([["k", "v"], ["item 10", "1"], ["Item 2", "2"], ["item 2", "3"], ["item 1", "4"]])));
    caret(e, 2, 0);
    e.commands.osTableSort("asc");
    expect(grid(e).map((r) => r[1])).toEqual(["v", "4", "2", "3", "1"]);
  });

  it("refuses tables with row-spanning cells", () => {
    const t = table([["a", "b"], ["1", "2"], ["3", "4"]]);
    (t.content[1]!.content[0] as { attrs?: object }).attrs = { rowspan: 2 };
    t.content[2]!.content.shift();
    const e = make(doc(t));
    caret(e, 1, 1);
    expect(e.commands.osTableSort("asc")).toBe(false);
  });

  it("parses numbers and dates the way people type them", () => {
    expect(["1,234.5", "1.234,5", "$12", "(40)", "12%", "−3", "1.2.3", "12-13"].map(parseNumber)).toEqual([1234.5, 1234.5, 12, -40, 12, -3, null, null]);
    expect(sortOrder(["11/13/2026", "2/1/2026", "Jan 5, 2025", "2026-01-01"], "asc")).toEqual([2, 3, 1, 0]);
    expect(parseDate("13/11/2026", true)).toBe(new Date(2026, 10, 13).getTime());
    expect(sortOrder(["13/11/2026", "02/12/2026", "01/01/2026"], "asc")).toEqual([2, 0, 1]);
  });

  it("reads inline atoms for keys (dates, status, mentions)", () => {
    const e = make(doc(p()));
    const node = e.schema.nodeFromJSON({ type: "tableCell", content: [{ type: "paragraph", content: [{ type: "date", attrs: { date: "2026-11-13" } }, { type: "text", text: " due" }] }] });
    expect(cellKey(node)).toBe("2026-11-13 due");
  });
});

describe("merge, split, rows and columns", () => {
  it("merges a cell selection and splits it back", () => {
    const e = make(doc(table([["a", "b"], ["c", "d"]])));
    const { pos, node } = firstTable(e);
    const map = TableMap.get(node);
    e.view.dispatch(e.state.tr.setSelection(CellSelection.create(e.state.doc, pos + 1 + map.map[2]!, pos + 1 + map.map[3]!)));
    expect(e.commands.mergeCells()).toBe(true);
    expect(firstTable(e).node.child(1).childCount).toBe(1);
    expect(firstTable(e).node.child(1).firstChild!.attrs.colspan).toBe(2);
    caret(e, 1, 0);
    expect(e.commands.splitCell()).toBe(true);
    expect(firstTable(e).node.child(1).childCount).toBe(2);
    e.state.doc.check();
  });

  it("Mod-Enter's command adds a row below and moves the caret into it", () => {
    const e = make(doc(table([["a", "b"], ["c", "d"]])));
    caret(e, 0, 1);
    e.commands.osTableAddRowBelow();
    expect(grid(e)).toEqual([["a", "b"], ["", ""], ["c", "d"]]);
    const $cell = e.state.selection.$from;
    expect($cell.node(-2).childCount).toBe(2);
    expect($cell.node(-1).textContent).toBe("");
  });

  it("moves rows and columns, numbers, layout, distribute and background", () => {
    const e = make(doc(table([["h1", "h2", "h3"], ["a", "b", "c"], ["d", "e", "f"]])));
    caret(e, 1, 0);
    e.commands.osTableMoveLine("row", 1, 2, firstTable(e).pos);
    expect(grid(e).map((r) => r[0])).toEqual(["h1", "d", "a"]);
    e.commands.osTableMoveLine("col", 0, 2, firstTable(e).pos);
    expect(grid(e)[0]).toEqual(["h2", "h3", "h1"]);
    caret(e, 1, 1);
    e.chain().osTableToggleNumbered().osTableSetLayout("wide").osTableSetBackground("teal").run();
    const node = firstTable(e).node;
    expect([node.attrs.numbered, node.attrs.layout, node.child(1).child(1).attrs.background]).toEqual([true, "wide", "teal"]);
    e.commands.osTableResizeColumn(24);
    expect(firstTable(e).node.firstChild!.firstChild!.attrs.colwidth).toEqual([96]);
    expect(firstTable(e).node.firstChild!.child(1).attrs.colwidth).toEqual([120]);
    e.commands.osTableDistribute();
    expect(firstTable(e).node.firstChild!.child(1).attrs.colwidth).toBeNull();
  });

  it("clears the caret's cell", () => {
    const e = make(doc(table([["a", "b"], ["c", "d"]])));
    caret(e, 1, 1);
    e.commands.osTableClearCells();
    expect(grid(e)).toEqual([["a", "b"], ["c", ""]]);
  });
});

describe("paste", () => {
  beforeAll(() => loadClipboard());
  it("pastes Google Sheets HTML as a new table", () => {
    const e = make(doc(p("Before"), p()));
    e.commands.setTextSelection(e.state.doc.content.size - 1);
    expect(paste(e, { "text/html": sheetsHtml, "text/plain": "ignored" })).toBe(true);
    expect(e.state.doc.child(1).type.name).toBe("table");
    expect(grid(e)[0]).toEqual(["Site", "MWh", "Status"]);
    e.state.doc.check();
  });

  it("fills cells from the caret and grows the table when the paste is bigger", () => {
    const e = make(doc(table([["a", "b"], ["c", "d"]])));
    caret(e, 1, 1);
    expect(paste(e, { "text/plain": "1\t2\n3\t4" })).toBe(true);
    expect(grid(e)).toEqual([["a", "b", ""], ["c", "1", "2"], ["", "3", "4"]]);
    e.state.doc.check();
  });

  it("leaves ordinary text and code blocks to the other paste handlers", () => {
    const e = make(doc(p("x")));
    expect(paste(e, { "text/plain": "just a sentence, with a comma" })).toBe(false);
    const c = make(doc({ type: "codeBlock", content: [{ type: "text", text: "x" }] }));
    c.commands.setTextSelection(2);
    expect(paste(c, { "text/plain": "a\tb\nc\td" })).toBe(false);
  });

  it("pastes a single copied cell inline", () => {
    const e = make(doc(p("ab")));
    e.commands.setTextSelection(2);
    expect(paste(e, { "text/html": "<table><tr><td><b>X</b></td></tr></table>" })).toBe(true);
    expect(e.state.doc.childCount).toBe(1);
    expect(e.state.doc.textContent).toBe("aXb");
  });
});

describe("Mod-Alt-o routing", () => {
  const caretIn = (e: Editor, text: string) => {
    let at = -1;
    e.state.doc.descendants((n, pos) => {
      if (at < 0 && n.isText && n.text === text) at = pos + 1;
    });
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, at)));
  };
  it("goes to the table when it is the innermost options block", () => {
    const panelInCell = { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [{ type: "panel", attrs: { kind: "info" }, content: [p("deep")] }] }, cell("plain")] }] };
    const e = make(doc({ type: "panel", attrs: { kind: "note" }, content: [table([["a", "b"], ["c", "d"]])] }, panelInCell, p("out")));
    caretIn(e, "c");
    expect(tableIsInnermost(e.state)).toBe(true);
    caretIn(e, "plain");
    expect(tableIsInnermost(e.state)).toBe(true);
    caretIn(e, "deep");
    expect(tableIsInnermost(e.state)).toBe(false);
    caretIn(e, "out");
    expect(tableIsInnermost(e.state)).toBe(false);
  });
});
