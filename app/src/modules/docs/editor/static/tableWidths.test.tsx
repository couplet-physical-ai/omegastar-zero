// @vitest-environment jsdom
// colwidth 0 is "this column has no width" (prosemirror-tables writes it) in every writer, and the painted table
// width is bounded: the largest valid table (1000 columns x 10000 px) cannot lay out a 10,000,000 px table.
import "../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { AllSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import { DocStatic } from "../DocStatic";
import DocEditorImpl from "../impl/DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import { CELL_MIN_WIDTH, MAX_COLUMNS, MAX_TABLE_WIDTH } from "../tableDom";
import type { DocServices } from "../types";

const services = { openLink: () => {} } as unknown as DocServices;
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const cell = (type: string, attrs: object, text = "x") => ({ type, attrs, content: [{ type: "paragraph", content: text ? [{ type: "text", text }] : [] }] });
const row = (...cells: object[]) => ({ type: "tableRow", content: cells });
const table = (id: string, ...rows: object[]) => ({ type: "table", attrs: { blockId: id }, content: rows });
const doc = (...blocks: object[]) => ({ type: "doc", content: blocks });

/** A merged header over one resized column ([0, 120], as fixTables writes it) and a table a peer set to all zeros. */
const ZEROS = doc(
  table("t1aaaaaaaa", row(cell("tableHeader", { colspan: 2, colwidth: [0, 120] })), row(cell("tableCell", {}), cell("tableCell", { colwidth: [120] }))),
  table("t2aaaaaaaa", row(cell("tableCell", { colwidth: [0] }), cell("tableCell", { colwidth: [0] }), cell("tableCell", { colwidth: [0] }))),
);

async function live(json: object) {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), json, ydoc.getXmlFragment("default"));
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  await act(async () => new Promise((res) => setTimeout(res, 0)));
  return r.container.querySelector(".ProseMirror") as HTMLElement & { editor: Editor };
}
const box = (html: string) => Object.assign(document.createElement("div"), { innerHTML: html });
const tidy = (style: string | null) => (style ?? "").replace(/\s/g, "").replace(/;$/, "");
const colStyles = (root: Element, id: string) => [...root.querySelectorAll(`[data-block-id="${id}"] col`)].map((c) => tidy(c.getAttribute("style")));
const tableStyle = (root: Element, id: string) => tidy(root.querySelector(`[data-block-id="${id}"] table`)!.getAttribute("style"));
/** Any width, min-width or max-width of 0 (or less), or a hidden/collapsed column, anywhere in `html`. */
const ZERO = /(^|[;\s"])(min-|max-)?width:\s*-?0(px)?\s*(;|"|$)|visibility:\s*(hidden|collapse)|display:\s*none/;

afterEach(cleanup);

describe("colwidth 0 is no width in every writer", () => {
  it("DocStatic, the live table view, getHTML and copy: 0 paints no width, never width 0; all zeros stay readable", async () => {
    const statik = box(renderToStaticMarkup(<DocStatic doc={ZEROS} width="narrow" services={services} />));
    const pm = await live(ZEROS);
    for (const root of [statik, pm]) {
      expect(colStyles(root, "t1aaaaaaaa")).toEqual([`min-width:${CELL_MIN_WIDTH}px`, "width:120px"]);
      expect(colStyles(root, "t2aaaaaaaa")).toEqual(Array(3).fill(`min-width:${CELL_MIN_WIDTH}px`));
      expect(tableStyle(root, "t2aaaaaaaa")).toBe(`min-width:${3 * CELL_MIN_WIDTH}px`);
      expect(root.innerHTML).not.toMatch(ZERO);
    }
    const html = pm.editor.getHTML();
    const copied = pm.editor.view.serializeForClipboard(new AllSelection(pm.editor.state.doc).content()).dom.innerHTML;
    for (const out of [html, copied]) {
      expect(out).toContain('data-colwidth="0,120"');
      expect(out).not.toMatch(/style="[^"]*width/);
      expect(out).not.toMatch(ZERO);
    }
  });
});

const widest = (n: number) => Array(n).fill(10000);
const px = (style: string, prop: string) => Number(new RegExp(`(^|;)${prop}:(\\d+)px`).exec(style)?.[2] ?? NaN);

describe("painted table width is bounded", () => {
  const LARGEST = doc(
    table("w1aaaaaaaa", row(cell("tableHeader", { colspan: MAX_COLUMNS, colwidth: widest(MAX_COLUMNS) }))),
    table("w2aaaaaaaa", row(...Array.from({ length: MAX_COLUMNS }, () => cell("tableCell", { colwidth: [10000] }, "")))),
    table("w3aaaaaaaa", row(cell("tableCell", { colwidth: [10000] }), cell("tableCell", {}), cell("tableCell", { colwidth: [10000] }))),
  );

  it("1000 columns x 10000 px (one merged cell, and 1000 cells) paint at most MAX_TABLE_WIDTH, in DocStatic and live", async () => {
    const t0 = performance.now();
    const statik = box(renderToStaticMarkup(<DocStatic doc={LARGEST} width="narrow" services={services} />));
    const pm = await live(LARGEST);
    expect(performance.now() - t0).toBeLessThan(20000);
    for (const root of [statik, pm]) {
      for (const id of ["w1aaaaaaaa", "w2aaaaaaaa"]) {
        const cols = colStyles(root, id);
        expect(cols).toHaveLength(MAX_COLUMNS);
        const width = px(tableStyle(root, id), "width");
        expect(width).toBeLessThanOrEqual(MAX_TABLE_WIDTH);
        expect(width).toBeGreaterThanOrEqual(MAX_COLUMNS * CELL_MIN_WIDTH);
        expect(cols.reduce((t, c) => t + px(c, "width"), 0)).toBe(width);
      }
      expect(px(tableStyle(root, "w3aaaaaaaa"), "min-width")).toBe(10000 * 2 + CELL_MIN_WIDTH);
      expect(root.innerHTML).not.toMatch(ZERO);
    }
  }, 60000);
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
