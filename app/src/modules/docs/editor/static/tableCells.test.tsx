// @vitest-environment jsdom
// DocStatic's table bounds: past the floor the rows within it, the note and a CSV of every row (counting stops
// at the floor); past 300,000 cells on a page, "Show table (N rows)", as the live editor paints it.
import "../testing/setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement, ReactNode } from "react";
import { getSchema } from "@tiptap/core";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import type { EditorView } from "@tiptap/pm/view";
import { DocStatic } from "../DocStatic";
import { renderBlocks, type JNode } from "./render";
import { fitRows, MAX_PAGE_CELLS, MAX_TABLE_CELLS, shownTables } from "../tableDom";
import { buildExtensions } from "../impl/extensions";
import { TableTools } from "../impl/features/tables/extension";
import { isHiddenTable, limitsPlugin, showTable } from "../impl/features/tables/limits";
import { OsTableView } from "../impl/domViews";
import type { DocServices } from "../types";

const services = { openLink: () => {} } as unknown as DocServices;
const cell = (text: string, attrs: object = {}) => ({ type: "tableCell", attrs, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const row = (cols: number, text: (c: number) => string) => ({ type: "tableRow", content: Array.from({ length: cols }, (_, c) => cell(text(c))) });
const doc = (...content: object[]) => ({ type: "doc", content });
const count = (html: string, s: string) => html.split(s).length - 1;
const blocks = (d: JNode) => (renderBlocks(d) as ReactElement<{ children: ReactNode[] }>).props.children;

/** 1000 rows x 100 columns (the floor exactly) and one row of one cell spanning the 100 columns: 100,001 cells. */
const big = () =>
  doc({
    type: "table",
    attrs: { blockId: "bigtable01" },
    content: [
      ...Array.from({ length: 1000 }, (_, r) => row(100, (c) => (r === 0 && c === 1 ? 'He said "hi", ok' : r === 0 && c === 2 ? "=SUM(A1)" : `r${r}c${c}`))),
      { type: "tableRow", content: [cell("last", { colspan: 100 })] },
    ],
  });

afterEach(() => {
  cleanup();
  shownTables.clear();
});

describe("a table past the display floor in DocStatic", () => {
  it("paints exactly the floor's cells, then the note with Copy and a status region", { timeout: 120_000 }, () => {
    const html = renderToStaticMarkup(<DocStatic doc={big()} width="narrow" services={services} />);
    expect(count(html, "<td")).toBe(MAX_TABLE_CELLS);
    expect(html).toContain('<div class="os-include-notice os-tbl-more"><span>Too large to show in full or edit here (over 100,000 cells): 1 more row not shown</span><button type="button" class="os-include-link">Copy table as CSV</button><span class="os-tbl-status" role="status"></span></div>');
  });

  it("reads row sizes only until the floor is passed (2,000 rows of 100: rows 0..1000)", () => {
    const sizes = vi.fn(() => ({ sum: 100, tall: [] }));
    expect(fitRows(2000, sizes)).toEqual({ rows: 1000, cells: MAX_TABLE_CELLS, over: true });
    expect(sizes).toHaveBeenCalledTimes(1001);
    const shared = row(100, (c) => `c${c}`);
    const read = new Set<number>();
    const rows = new Proxy(Array.from({ length: 2000 }, () => shared), {
      get: (target, k, recv) => (typeof k === "string" && /^\d+$/.test(k) && read.add(Number(k)), Reflect.get(target, k, recv)),
    });
    renderToStaticMarkup(<>{blocks(doc({ type: "table", content: rows }) as JNode)}</>);
    expect(Math.max(...read)).toBe(1000);
  });

  it("copies every row as CSV from its note, loading the CSV code on click", { timeout: 120_000 }, async () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } });
    const wrapper = blocks(big() as JNode)[0] as ReactElement<{ children: ReactNode[] }>;
    const r = render(<div className="os-doc-body">{wrapper.props.children[1]}</div>);
    fireEvent.click(r.getByRole("button", { name: "Copy table as CSV" }));
    await vi.waitFor(() => expect(r.getByRole("status").textContent).toBe("Copied 100,001 cells"), { timeout: 60_000 });
    const lines = copied[0]!.split("\r\n");
    expect(lines).toHaveLength(1002);
    expect(lines[0]!.startsWith(`r0c0,"He said ""hi"", ok",'=SUM(A1),r0c3,`)).toBe(true);
    expect(lines[999]!.endsWith(",r999c99")).toBe(true);
    expect(lines[1000]).toBe(`last${",".repeat(99)}`);
  });
});

/** Six tables of 70,000 cells (70 rows x 1000 columns): four paint (280,000), the fifth and sixth would pass 300,000. */
const page = () => doc(...Array.from({ length: 6 }, (_, i) => ({ type: "table", attrs: { blockId: `pagetbl0${i + 1}` }, content: Array.from({ length: 70 }, () => row(1000, () => "x")) })));
const SHOW = '<button type="button" class="os-include-link">Show table (70 rows)</button>';

describe("the page bound", () => {
  it("collapses the tables that would pass MAX_PAGE_CELLS, in DocStatic and the live editor alike", { timeout: 120_000 }, () => {
    const json = page();
    const html = renderToStaticMarkup(<DocStatic doc={json} width="narrow" services={services} />);
    expect(count(html, "<td")).toBe(4 * 70_000);
    expect(4 * 70_000).toBeLessThanOrEqual(MAX_PAGE_CELLS);
    expect(count(html, SHOW)).toBe(2);
    expect(html).toContain(`<div class="tableWrapper" data-block-id="pagetbl05"><div class="os-include-notice os-tbl-more">${SHOW}</div></div>`);

    const schema = getSchema([...buildExtensions(), TableTools]);
    const state = EditorState.create({ doc: schema.nodeFromJSON(json), plugins: [limitsPlugin({} as Editor)] });
    const hidden = [0, 1, 2, 3, 4, 5].filter((i) => isHiddenTable(state, state.doc.child(i)));
    expect(hidden).toEqual([4, 5]);
    const view = { state, dom: document.createElement("div") } as unknown as EditorView;
    const live = new OsTableView(state.doc.child(4), 48, view);
    live.dom.removeAttribute("contenteditable");
    expect(live.dom.outerHTML).toBe(`<div class="tableWrapper" data-block-id="pagetbl05"><div class="os-include-notice os-tbl-more">${SHOW}</div></div>`);
    expect(live.contentDOM).toBeUndefined();

    const shown = view as unknown as { state: EditorState; dispatch(tr: Transaction): void };
    shown.dispatch = (tr) => void (shown.state = shown.state.apply(tr));
    showTable(view, state.doc.child(4));
    expect(isHiddenTable(shown.state, shown.state.doc.child(4))).toBe(false);
    expect(live.update(shown.state.doc.child(4))).toBe(false);
    expect(new OsTableView(shown.state.doc.child(4), 48, view).contentDOM).toBeDefined();
    expect(isHiddenTable(shown.state, shown.state.doc.child(5))).toBe(true);
  });

  it("counts tables nested in other blocks, and collapses those in the block that passes the bound", { timeout: 120_000 }, () => {
    const [t1, t2, t3, t4, t5, t6] = page().content;
    const json = doc(t1!, t2!, t3!, { type: "blockquote", content: [t4, { type: "paragraph" }] }, { type: "blockquote", content: [t5, t6] });
    const html = renderToStaticMarkup(<DocStatic doc={json} width="narrow" services={services} />);
    expect(count(html, "<td")).toBe(4 * 70_000);
    expect(count(html, SHOW)).toBe(2);
    const schema = getSchema([...buildExtensions(), TableTools]);
    const state = EditorState.create({ doc: schema.nodeFromJSON(json), plugins: [limitsPlugin({} as Editor)] });
    const nested = [state.doc.child(3).child(0), state.doc.child(4).child(0), state.doc.child(4).child(1)];
    expect(nested.map((t) => isHiddenTable(state, t))).toEqual([false, true, true]);
  });

  it("paints a collapsed table in place when shown, and the page plan then counts it", { timeout: 120_000 }, async () => {
    const json = page() as JNode;
    const r = render(<div className="os-doc-body">{blocks(json)[4]}</div>);
    expect(r.container.querySelectorAll("td")).toHaveLength(0);
    act(() => fireEvent.click(r.getByRole("button", { name: "Show table (70 rows)" })));
    expect(r.container.querySelectorAll("td")).toHaveLength(70_000);
    expect(shownTables.has("pagetbl05")).toBe(true);
    r.unmount();
    const html = renderToStaticMarkup(<DocStatic doc={page()} width="narrow" services={services} />);
    expect(count(html, "<td")).toBe(5 * 70_000);
    expect(count(html, SHOW)).toBe(1);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
