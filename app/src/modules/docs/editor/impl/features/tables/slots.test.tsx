// @vitest-environment jsdom
// Table size counts slots (TableMap's width x rows, as docs-model's server check does), so a few wide cells
// count as the grid they make. A peer's (or an older client's) growth always applies: past the cap the table
// stays editable for text, past the floor it paints in part; the page loads either way.
import "../../../testing/setup";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "../../DocEditorImpl";
import { pmSchema } from "../../../../schema/pm";
import { fitRows, MAX_TABLE_CELLS, rowSpans } from "../../../tableDom";
import type { DocServices } from "../../../types";
import { makeApi } from "../../api";
import { AUTHOR_CAP_TEXT } from "./limits";
import { fitTable } from "./limits";

const services = { openLink: () => {} } as unknown as DocServices;
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));

type Cell = { colspan?: number; rowspan?: number };
const fit = (rows: Cell[][]) => fitRows(rows.length, (r) => rowSpans(rows[r]!.length, (c) => rows[r]![c]));
/** docs-model's shared case: a first row of one colspan-1000 cell, then one-cell rows. */
const wideRows = (n: number): Cell[][] => [[{ colspan: 1000 }], ...Array.from({ length: n - 1 }, () => [{}])];

describe("counting slots (the same numbers as the server's docmodel tests/table_cap.test.ts)", () => {
  it("one colspan-1000 cell over 20 rows is 20,000; over 21 rows 21,000", () => {
    expect(fit(wideRows(20))).toEqual({ rows: 20, cells: 20_000, over: false });
    expect(fit(wideRows(21)).cells).toBe(21_000);
  });

  it("a rowspan stops at the last row; ragged rows count the widest; spans are clamped as the schema", () => {
    expect(fit([[{ rowspan: 65534, colspan: 5 }, {}], [{}], [{}]])).toEqual({ rows: 3, cells: 18, over: false });
    expect(fit([[{}, {}, {}], [{}, {}, {}, {}, {}], [{}, {}]]).cells).toBe(15);
    expect(fit([[{ colspan: 5000, rowspan: 0 }], [{}]]).cells).toBe(2000);
  });

  it("the floor counts slots too: 101 rows under a colspan-1000 cell paint 100 rows", () => {
    expect(fit(wideRows(101))).toEqual({ rows: 100, cells: MAX_TABLE_CELLS, over: true });
  });
});

const p = (t: string, id?: string) => ({ type: "paragraph", attrs: { blockId: id ?? null }, content: t ? [{ type: "text", text: t }] : [] });
const cellJson = (t: string, colspan = 1) => ({ type: "tableCell", attrs: { colspan }, content: [p(t)] });
/** Rows of one colspan-1000 cell: 1,000 slots a row from one node (no holes, so prosemirror-tables pads nothing). */
const wideTable = (id: string, n: number) => ({
  type: "table",
  attrs: { blockId: id },
  content: Array.from({ length: n }, (_, r) => ({ type: "tableRow", content: [cellJson(`r${r}`, 1000)] })),
});

async function mount(json: object) {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), json, ydoc.getXmlFragment("default"));
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  for (let i = 0; i < 5; i += 1) await tick();
  const editor = (r.container.querySelector(".ProseMirror") as HTMLElement & { editor: Editor }).editor;
  return { r, ydoc, editor };
}
const tableAt = (e: Editor) => e.state.doc.child(1);
const slots = (e: Editor) => fitTable(tableAt(e)).cells;
/** A peer (an older client: no cap) changes the shared doc; the update reaches this editor as Yjs. */
function peerEdit(ydoc: Y.Doc, edit: (rows: Y.XmlElement) => void) {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
  edit(peer.getXmlFragment("default").get(1) as Y.XmlElement);
  act(() => Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(ydoc))));
}
const newRow = (text: string) => {
  const row = new Y.XmlElement("tableRow");
  const cell = new Y.XmlElement("tableCell");
  cell.setAttribute("colspan", 1000 as unknown as string);
  const para = new Y.XmlElement("paragraph");
  para.insert(0, [new Y.XmlText(text)]);
  cell.insert(0, [para]);
  row.insert(0, [cell]);
  return row;
};

const warn = console.warn;
beforeAll(() => void vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void (a.join(" ").includes("Invalid access") || warn(...a))));
afterAll(() => void vi.restoreAllMocks());

describe("in the live editor", () => {
  it("a 20,000-slot table of 20 one-cell rows takes no row or column; a 21-row one is not created; text and shrinking pass", { timeout: 120_000 }, async () => {
    const m = await mount({ type: "doc", content: [p("start", "p1aaaaaaaa"), wideTable("t1aaaaaaaa", 20), p("end", "p2aaaaaaaa")] });
    expect(slots(m.editor)).toBe(20_000);
    const at = m.editor.state.doc.firstChild!.nodeSize;
    act(() => void m.editor.commands.setTextSelection(at + 4));
    const before = m.editor.state.doc;
    act(() => void m.editor.commands.addRowAfter());
    act(() => void m.editor.commands.addColumnAfter());
    await tick();
    expect(m.editor.state.doc.eq(before)).toBe(true);
    expect(m.r.container.querySelector(".os-tbl-said")?.textContent?.trim()).toBe(AUTHOR_CAP_TEXT);
    act(() => void m.editor.commands.insertContent("typed "));
    expect(tableAt(m.editor).firstChild!.textContent.startsWith("typed ")).toBe(true);
    const api = makeApi(m.editor, { openFind() {}, openShortcuts() {} });
    const doc = m.editor.state.doc;
    act(() => void api.insertContent(wideTable("t2aaaaaaaa", 21), { format: "json" }));
    expect(m.editor.state.doc.eq(doc)).toBe(true);
    act(() => void m.editor.commands.deleteRow());
    expect(slots(m.editor)).toBe(19_000);
    m.r.unmount();
  });

  it("a peer grows a table past 20,000 slots: it applies; text still goes in; growth here is refused", { timeout: 120_000 }, async () => {
    const m = await mount({ type: "doc", content: [p("start", "p1aaaaaaaa"), wideTable("t1aaaaaaaa", 20), p("end", "p2aaaaaaaa")] });
    peerEdit(m.ydoc, (t) => t.insert(t.length, [newRow("peer a"), newRow("peer b")]));
    await tick();
    expect([tableAt(m.editor).childCount, slots(m.editor)]).toEqual([22, 22_000]);
    const at = m.editor.state.doc.firstChild!.nodeSize;
    act(() => void m.editor.commands.setTextSelection(at + 4));
    act(() => void m.editor.commands.insertContent("mine "));
    expect(m.ydoc.getXmlFragment("default").toString()).toContain("mine ");
    const before = m.editor.state.doc;
    act(() => void m.editor.commands.addRowAfter());
    expect(m.editor.state.doc.eq(before)).toBe(true);
    m.r.unmount();
  });

  it("a peer grows a table past the 100,000-slot floor: it paints in part, read-only; the page stays editable", { timeout: 120_000 }, async () => {
    const m = await mount({ type: "doc", content: [p("start", "p1aaaaaaaa"), wideTable("t1aaaaaaaa", 100), p("end", "p2aaaaaaaa")] });
    peerEdit(m.ydoc, (t) => t.insert(t.length, [newRow("past the floor")]));
    await tick();
    expect(fitTable(tableAt(m.editor))).toEqual({ rows: 100, cells: MAX_TABLE_CELLS, over: true });
    expect(m.r.container.querySelector(".os-tbl-more")?.textContent).toContain("1 more row not shown");
    act(() => void m.editor.commands.setTextSelection(1));
    act(() => void m.editor.commands.insertContent("still "));
    expect(m.editor.state.doc.firstChild!.textContent).toBe("still start");
    m.r.unmount();
  });
});
