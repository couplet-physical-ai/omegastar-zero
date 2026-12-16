// @vitest-environment jsdom
import "../../../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { buildExtensions } from "../../extensions";
import { TableTools } from "./extension";
import { snapOf } from "./useTable";
import { barSpot, TableToolbar, type BarSpace } from "./Toolbar";

const BAR = 36;
const GAP = 8;
const rect = (top: number, bottom: number) => new DOMRect(40, top, 600, bottom - top);
/** The bar's [top, bottom] for a spot (placement top-start, offset GAP). */
const barAt = (s: BarSpace): [number, number] => {
  const a = barSpot(s);
  return [a.top - GAP - BAR, a.top - GAP];
};
const overlaps = (bar: [number, number], top: number, bottom: number) => bar[0] < bottom && bar[1] > top;

describe("table toolbar placement", () => {
  it("never covers the block right above the table: it goes under the table when the gap above is small", () => {
    const space: BarSpace = { table: rect(300, 400), row: rect(320, 350), safe: 60, above: 288, bottom: 900 };
    const bar = barAt(space);
    expect(overlaps(bar, 200, 288)).toBe(false);
    expect(overlaps(bar, 300, 400)).toBe(false);
    expect(bar[0]).toBeGreaterThanOrEqual(400);
  });

  it("sits above the table when the gap there is free", () => {
    expect(barAt({ table: rect(300, 400), row: null, safe: 60, above: 200, bottom: 900 })[1]).toBe(292);
  });

  it("stays clear of the caret's row and the text above when the table runs off screen", () => {
    const space: BarSpace = { table: rect(300, 2000), row: rect(500, 530), safe: 60, above: 288, bottom: 900 };
    const bar = barAt(space);
    expect(overlaps(bar, 200, 288) || overlaps(bar, 500, 530)).toBe(false);
  });
});

describe("table toolbar focus (Mod-Alt-o)", () => {
  let editor: Editor | null = null;
  const element = document.createElement("div");
  afterEach(() => {
    cleanup();
    editor?.destroy();
    element.remove();
    editor = null;
  });

  it("focuses the bar once it mounts when the key came first", async () => {
    document.body.appendChild(element);
    const cell = { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }] };
    const content = { type: "doc", content: [{ type: "table", content: [{ type: "tableRow", content: [cell, cell] }] }] };
    editor = new Editor({ element, extensions: [...buildExtensions(), TableTools], content });
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 4)));
    editor.view.focus();
    const key = new KeyboardEvent("keydown", { key: "o", code: "KeyO", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
    editor.view.dom.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(true);
    render(createElement(TableToolbar, { editor, snap: snapOf(editor.state)!, show: true }));
    for (let i = 0; i < 20 && !document.activeElement?.closest(".os-tbl-tb"); i += 1) await act(() => new Promise((r) => setTimeout(r, 16)));
    expect(document.activeElement?.closest(".os-tbl-tb")).not.toBeNull();
  });
});
