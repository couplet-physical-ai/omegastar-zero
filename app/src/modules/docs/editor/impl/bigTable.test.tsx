// @vitest-environment jsdom
// A table past the floor in the live editor (1000 x 100 cells plus one row of one cell spanning 100 = 100,001):
// the floor's rows read-only, CSV of every row, the page editable, no Yjs write on open, peers, undo, read-only.
import "../testing/setup";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment, ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
import { AddMarkStep } from "@tiptap/pm/transform";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import DocEditorImpl from "./DocEditorImpl";
import { DocStatic } from "../DocStatic";
import { pmSchema } from "../../schema/pm";
import { MAX_TABLE_CELLS } from "../tableDom";
import { FLOOR_EDIT_TEXT } from "./features/tables/limits";
import type { DocServices } from "../types";

const COLS = 100;
const ROWS = 1000;
const CELLS = ROWS * COLS + 1;
/** Two elements a painted cell (td, p), one a row, and a frame: the work opening it costs, as a node count. */
const ELEMENT_BUDGET = 2 * MAX_TABLE_CELLS + ROWS + 1_000;

const text = (r: number, c: number) => (r === 0 && c === 1 ? 'He said "hi", ok' : r === 0 && c === 2 ? "=SUM(A1)" : `r${r}c${c}`);
const cell = (t: string, attrs: object = {}) => ({ type: "tableCell", attrs, content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
const row = (r: number) => ({ type: "tableRow", content: Array.from({ length: COLS }, (_, c) => cell(text(r, c))) });
const para = (id: string, t: string) => ({ type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text: t }] });
const bigDoc = () => ({
  type: "doc",
  content: [
    para("before0001", "before"),
    { type: "table", attrs: { blockId: "bigtable01" }, content: [...Array.from({ length: ROWS }, (_, r) => row(r)), { type: "tableRow", content: [cell("last", { colspan: COLS })] }] },
    para("after00001", "after"),
  ],
});

const services = { openLink: () => {} } as unknown as DocServices;
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));

async function mount(ydoc: Y.Doc, readOnly = false) {
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={readOnly} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  for (let i = 0; i < 5; i += 1) await tick();
  const pm = r.container.querySelector(".ProseMirror") as HTMLElement & { editor: Editor };
  return { r, pm, editor: pm.editor };
}

const tableOf = (doc: PMNode) => doc.child(1);
const cellsOf = (t: PMNode) => {
  let n = 0;
  t.forEach((r) => (n += r.childCount));
  return n;
};
const yText = (ydoc: Y.Doc) => ydoc.getXmlFragment("default").toString();

/** keepRaw reads the attrs of Y elements y-sync has not added yet: Yjs warns once per new cell attr (reported
 * to the orchestrator; not this file's subject). Every other warning still prints. */
const warn = console.warn;
beforeAll(() => void vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void (a.join(" ").includes("Invalid access") || warn(...a))));
afterAll(() => void vi.restoreAllMocks());

/** Parts of the over-floor table, attributes and styles canonical: frame, first and last painted rows, the note. */
function parts(html: string): string[] {
  const box = document.createElement("div");
  const tr = (at: number) => html.slice(at, html.indexOf("</tr>", at) + 5);
  const open = html.slice(html.indexOf('<div class="tableWrapper"'), html.indexOf("<colgroup>"));
  const pieces = [`${open}</table></div>`, html.slice(html.indexOf("<colgroup>"), html.indexOf("</colgroup>") + 11), tr(html.indexOf("<tr>")), tr(html.lastIndexOf("<tr>")), html.slice(html.indexOf('<div class="os-include-notice os-tbl-more">'), html.indexOf("</div>", html.indexOf('<div class="os-include-notice os-tbl-more">')) + 6)];
  return pieces.map((piece) => {
    box.innerHTML = piece.startsWith("<tr") ? `<table><tbody>${piece}</tbody></table>` : piece.startsWith("<colgroup") ? `<table>${piece}</table>` : piece;
    for (const el of box.querySelectorAll("[style]")) el.setAttribute("style", el.getAttribute("style")!.replace(/\s/g, "").replace(/;$/, ""));
    for (const el of box.querySelectorAll("[contenteditable]")) el.removeAttribute("contenteditable");
    return box.innerHTML;
  });
}

let copied: string[] = [];
beforeAll(() => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } });
});

async function copyAll(root: HTMLElement): Promise<string> {
  copied = [];
  const note = root.querySelector(".os-tbl-more")!;
  fireEvent.click(note.querySelector("button")!);
  for (let i = 0; i < 400 && !(note.querySelector(".os-tbl-status")!.textContent ?? "").startsWith("Copied"); i += 1) await tick();
  expect(note.querySelector(".os-tbl-status")!.textContent).toBe(`Copied ${CELLS.toLocaleString("en-US")} cells`);
  expect(copied).toHaveLength(1);
  return copied[0]!;
}

function expectCsv(csv: string) {
  const lines = csv.split("\r\n");
  expect(lines).toHaveLength(ROWS + 2);
  expect(lines[0]!.startsWith(`r0c0,"He said ""hi"", ok",'=SUM(A1),r0c3,`)).toBe(true);
  expect(lines[ROWS - 1]!.endsWith(`,r${ROWS - 1}c${COLS - 1}`)).toBe(true);
  expect(lines[ROWS]).toBe(`last${",".repeat(COLS - 1)}`);
  expect(lines[ROWS + 1]).toBe("");
}

describe("a 100,001-cell table in the live editor", () => {
  const ydoc = new Y.Doc();
  const writes: unknown[] = [];
  let m: Awaited<ReturnType<typeof mount>>;

  beforeAll(async () => {
    prosemirrorJSONToYXmlFragment(pmSchema(), bigDoc(), ydoc.getXmlFragment("default"));
    ydoc.on("update", (_u: Uint8Array, origin: unknown) => writes.push(origin));
    m = await mount(ydoc);
  }, 120_000);
  afterAll(() => m?.r.unmount());

  it("paints the floor's rows read-only within the element budget, says what is not shown, and writes nothing", () => {
    expect(cellsOf(tableOf(m.editor.state.doc))).toBe(CELLS);
    const wrapper = m.pm.querySelector('[data-block-id="bigtable01"]')!;
    expect(wrapper.querySelectorAll("td").length).toBe(MAX_TABLE_CELLS);
    expect(m.pm.getElementsByTagName("*").length).toBeLessThanOrEqual(ELEMENT_BUDGET);
    expect(wrapper.getAttribute("contenteditable")).toBe("false");
    expect(wrapper.querySelector(".os-tbl-more > span")!.textContent).toBe("Too large to show in full or edit here (over 100,000 cells): 1 more row not shown");
    expect(wrapper.querySelector(".os-tbl-more > button")!.textContent).toBe("Copy table as CSV");
    expect(writes.filter((o) => o === ySyncPluginKey)).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("paints what DocStatic paints for it (no shift at the takeover)", { timeout: 60_000 }, () => {
    const statik = parts(renderToStaticMarkup(<DocStatic doc={bigDoc()} width="narrow" services={services} />));
    const live = parts(m.pm.querySelector('[data-block-id="bigtable01"]')!.outerHTML);
    expect(live).toEqual(statik);
    expect(live[4]).toContain("1 more row not shown");
  });

  it("keeps the paragraphs before and after it editable, through to Yjs", { timeout: 60_000 }, async () => {
    act(() => void m.editor.view.dispatch(m.editor.state.tr.insertText("!", 7)));
    const end = m.editor.state.doc.content.size - 1;
    act(() => void m.editor.view.dispatch(m.editor.state.tr.insertText("?", end)));
    await tick();
    expect(m.editor.state.doc.firstChild!.textContent).toBe("before!");
    expect(m.editor.state.doc.lastChild!.textContent).toBe("after?");
    expect(yText(ydoc)).toContain("before!");
    expect(yText(ydoc)).toContain("after?");
  });

  it("refuses a local edit inside it (text, attributes, marks over it) and says so; nothing reaches Yjs", { timeout: 60_000 }, async () => {
    const before = m.editor.state.doc;
    const at = before.firstChild!.nodeSize;
    const n = writes.length;
    act(() => void m.editor.view.dispatch(m.editor.state.tr.insertText("Z", at + 4)));
    act(() => void m.editor.view.dispatch(m.editor.state.tr.setNodeAttribute(at, "layout", "wide")));
    act(() => void m.editor.view.dispatch(m.editor.state.tr.setNodeAttribute(at + 2, "background", "red")));
    const bold = new AddMarkStep(0, before.content.size, m.editor.schema.marks.bold!.create());
    act(() => void m.editor.view.dispatch(m.editor.state.tr.step(bold)));
    await tick();
    expect(m.editor.state.doc.eq(before)).toBe(true);
    expect(writes.length).toBe(n);
    expect(m.r.container.querySelector(".os-tbl-said")!.textContent!.trim()).toBe(FLOOR_EDIT_TEXT);
  });

  it("copies every row as CSV, quoted and formula-guarded; the guard is in the CSV only, never in the page", async () => {
    const [before, n] = [yText(ydoc), writes.length];
    expectCsv(await copyAll(m.pm));
    expect(tableOf(m.editor.state.doc).child(0).child(2).textContent).toBe("=SUM(A1)");
    expect([yText(ydoc) === before, writes.length]).toEqual([true, n]);
  }, 60_000);

  it("applies a peer's edit inside it and repaints that row", { timeout: 60_000 }, async () => {
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
    peer.on("update", (u: Uint8Array) => Y.applyUpdate(ydoc, u, "peer"));
    const table = peer.getXmlFragment("default").get(1) as Y.XmlElement;
    const first = ((table.get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement;
    act(() => (first.get(0) as Y.XmlText).insert(0, "peer-"));
    await tick();
    expect(tableOf(m.editor.state.doc).firstChild!.firstChild!.textContent).toBe("peer-r0c0");
    expect(m.pm.querySelector('[data-block-id="bigtable01"] td')!.textContent).toBe("peer-r0c0");
  });

  it("deletes as one block, comes back whole on undo, and moves like any block", { timeout: 120_000 }, async () => {
    const um = yUndoPluginKey.getState(m.editor.state)!.undoManager;
    um.stopCapturing();
    const at = m.editor.state.doc.firstChild!.nodeSize;
    act(() => void m.editor.commands.osDeleteBlock(at));
    await tick();
    expect(m.editor.state.doc.childCount).toBe(2);
    expect(yText(ydoc)).not.toContain("r999c99");
    act(() => void m.editor.commands.undo());
    await tick();
    const back = tableOf(m.editor.state.doc);
    expect(cellsOf(back)).toBe(CELLS);
    expect(back.firstChild!.firstChild!.textContent).toBe("peer-r0c0");
    expect(back.child(ROWS - 1).lastChild!.textContent).toBe(`r${ROWS - 1}c${COLS - 1}`);
    expect(back.lastChild!.textContent).toBe("last");
    expect(m.pm.querySelectorAll('[data-block-id="bigtable01"] td').length).toBe(MAX_TABLE_CELLS);

    const said = m.r.container.querySelector(".os-tbl-said")?.textContent;
    act(() => void m.editor.commands.osMoveBlock("down", m.editor.state.doc.firstChild!.nodeSize));
    await tick();
    expect(m.r.container.querySelector(".os-tbl-said")?.textContent).toBe(said);
    const moved = m.editor.state.doc.child(2);
    expect(moved.type.name).toBe("table");
    expect(cellsOf(moved)).toBe(CELLS);
    expect(yText(ydoc).indexOf("after?")).toBeLessThan(yText(ydoc).indexOf("r0c0"));
  });
});

describe("a read-only viewer of the 100,001-cell table", () => {
  let m: Awaited<ReturnType<typeof mount>>;
  beforeAll(async () => {
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), bigDoc(), ydoc.getXmlFragment("default"));
    m = await mount(ydoc, true);
  }, 120_000);
  afterAll(() => m?.r.unmount());

  it("gets the same floor paint and the same copy", async () => {
    expect(m.editor.isEditable).toBe(false);
    expect(m.pm.querySelectorAll('[data-block-id="bigtable01"] td').length).toBe(MAX_TABLE_CELLS);
    expect(m.pm.querySelector(".os-tbl-more > span")!.textContent).toBe("Too large to show in full or edit here (over 100,000 cells): 1 more row not shown");
    expectCsv(await copyAll(m.pm));
  }, 60_000);
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
