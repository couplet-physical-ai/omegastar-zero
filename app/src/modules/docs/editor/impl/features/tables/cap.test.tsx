// @vitest-environment jsdom
// The 20,000-cell authoring cap: a paste, insert or create past it is refused whole (doc and Yjs unchanged, said
// and shown); typing never counts, so a peer's 25,000-cell table stays editable for text and moves as a block.
import "../../../testing/setup";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import DocEditorImpl from "../../DocEditorImpl";
import { pmSchema } from "../../../../schema/pm";
import { MAX_AUTHOR_CELLS } from "../../../tableDom";
import type { DocServices } from "../../../types";
import { makeApi } from "../../api";
import { handleTablePaste, loadClipboard } from "./paste";
import { AUTHOR_CAP_TEXT } from "./limits";
import { loadKit } from "../../paste/lazy";

const services = { openLink: () => {} } as unknown as DocServices;
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));

const cell = (t: string, id?: string) => ({ type: "tableCell", content: [{ type: "paragraph", attrs: { blockId: id ?? null }, content: [{ type: "text", text: t }] }] });
/** `ids`: cell paragraphs carry blockIds, as a peer's do (else moving it makes the blockId pass name them all). */
const table = (id: string, rows: number, cols: number, ids = false) => ({
  type: "table",
  attrs: { blockId: id },
  content: Array.from({ length: rows }, (_, r) => ({ type: "tableRow", content: Array.from({ length: cols }, (_col, c) => cell(`${r}.${c}`, ids ? `cell-${r}-${c}` : undefined)) })),
});
const para = (id: string, t: string) => ({ type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text: t }] });

async function mount(json: object) {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), json, ydoc.getXmlFragment("default"));
  const writes: unknown[] = [];
  ydoc.on("update", (_u: Uint8Array, origin: unknown) => writes.push(origin));
  const r = render(<DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />);
  for (let i = 0; i < 5; i += 1) await tick();
  const editor = (r.container.querySelector(".ProseMirror") as HTMLElement & { editor: Editor }).editor;
  return { r, ydoc, writes, editor };
}

const cellsOf = (t: PMNode) => {
  let n = 0;
  t.forEach((row) => (n += row.childCount));
  return n;
};
const tables = (doc: PMNode) => {
  const out: PMNode[] = [];
  doc.forEach((b) => b.type.name === "table" && out.push(b));
  return out;
};
const said = (m: { r: { container: HTMLElement } }) => m.r.container.querySelector(".os-tbl-said")?.textContent?.trim();
const toast = () => document.querySelector(".os-tbl-refused")?.textContent;
const tsv = (rows: number, cols: number) => Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_col, c) => `v${r}-${c}`).join("\t")).join("\n");
const htmlTable = (rows: number, cols: number) => `<table>${Array.from({ length: rows }, (_, r) => `<tr>${Array.from({ length: cols }, (_col, c) => `<td>h${r}-${c}</td>`).join("")}</tr>`).join("")}</table>`;
const pasteEvent = (data: Record<string, string>) => ({ clipboardData: { getData: (t: string) => data[t] ?? "", types: Object.keys(data) }, preventDefault() {} }) as unknown as ClipboardEvent;

/** Runs `fn` and checks it changed nothing: the doc, Yjs, and a message said and shown. */
async function refused(m: Awaited<ReturnType<typeof mount>>, fn: () => unknown) {
  const doc = m.editor.state.doc;
  const n = m.writes.length;
  act(() => void fn());
  await tick();
  expect(m.editor.state.doc.eq(doc)).toBe(true);
  expect(m.writes.length).toBe(n);
  expect(said(m)).toBe(AUTHOR_CAP_TEXT);
  expect(toast()).toBe(AUTHOR_CAP_TEXT);
}

/** keepRaw reads the attrs of Y elements y-sync has not added yet: Yjs warns once per new cell attr (reported
 * to the orchestrator; not this file's subject). Every other warning still prints. */
const warn = console.warn;
beforeAll(() => void vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void (a.join(" ").includes("Invalid access") || warn(...a))));
afterAll(() => void vi.restoreAllMocks());

describe("the 20,000-cell authoring cap", () => {
  let m: Awaited<ReturnType<typeof mount>>;
  beforeAll(async () => {
    await loadClipboard();
    await loadKit();
    m = await mount({ type: "doc", content: [para("p1aaaaaaaa", "start"), table("t1aaaaaaaa", 1999, 10), para("p2aaaaaaaa", "end")] });
  }, 120_000);
  afterAll(() => m?.r.unmount());

  it("refuses a spreadsheet paste of 20,001 cells (TSV, HTML, and the host's insertContent) whole", { timeout: 120_000 }, async () => {
    act(() => void m.editor.commands.setTextSelection(3));
    await refused(m, () => handleTablePaste(m.editor.view, pasteEvent({ "text/plain": tsv(6667, 3) })));
    await refused(m, () => handleTablePaste(m.editor.view, pasteEvent({ "text/html": htmlTable(6667, 3), "text/plain": tsv(6667, 3) })));
    await refused(m, () => m.editor.view.pasteHTML(htmlTable(6667, 3)));
    const api = makeApi(m.editor, { openFind() {}, openShortcuts() {} });
    await refused(m, () => api.insertContent(table("t9aaaaaaaa", 6667, 3), { format: "json" }));
    expect(tables(m.editor.state.doc)).toHaveLength(1);
  });

  it("lets insert row take a table to 20,000 and refuses the row, column and Mod-Enter row past it", { timeout: 120_000 }, async () => {
    const start = m.editor.state.doc.firstChild!.nodeSize;
    act(() => void m.editor.commands.setTextSelection(start + 4));
    act(() => void m.editor.commands.addRowAfter());
    await tick();
    expect(cellsOf(tables(m.editor.state.doc)[0]!)).toBe(MAX_AUTHOR_CELLS);
    await refused(m, () => m.editor.commands.addRowAfter());
    await refused(m, () => m.editor.commands.addColumnAfter());
    await refused(m, () => m.editor.commands.osTableAddRowBelow());
    expect(cellsOf(tables(m.editor.state.doc)[0]!)).toBe(MAX_AUTHOR_CELLS);
  });

  it("still pastes a table of exactly 20,000 cells", { timeout: 120_000 }, async () => {
    act(() => void m.editor.commands.setTextSelection(m.editor.state.doc.content.size - 1));
    act(() => void handleTablePaste(m.editor.view, pasteEvent({ "text/plain": tsv(1000, 20) })));
    await tick();
    expect(tables(m.editor.state.doc).map(cellsOf)).toEqual([MAX_AUTHOR_CELLS, MAX_AUTHOR_CELLS]);
  });
});

describe("a peer's 25,000-cell table", () => {
  let m: Awaited<ReturnType<typeof mount>>;
  beforeAll(async () => {
    m = await mount({ type: "doc", content: [para("p1aaaaaaaa", "start"), table("t1aaaaaaaa", 250, 100, true), para("p2aaaaaaaa", "end")] });
  }, 120_000);
  afterAll(() => m?.r.unmount());

  it("takes typing in a cell, refuses growth, allows shrinking, and moves as a block", { timeout: 120_000 }, async () => {
    const at = m.editor.state.doc.firstChild!.nodeSize;
    act(() => void m.editor.commands.setTextSelection(at + 4));
    act(() => void m.editor.commands.insertContent("typed "));
    await tick();
    expect(tables(m.editor.state.doc)[0]!.firstChild!.firstChild!.textContent).toBe("typed 0.0");
    expect(m.ydoc.getXmlFragment("default").toString()).toContain("typed 0.0");
    await refused(m, () => m.editor.commands.addRowAfter());
    act(() => void m.editor.commands.deleteRow());
    await tick();
    expect(cellsOf(tables(m.editor.state.doc)[0]!)).toBe(25_000 - 100);
    act(() => void m.editor.commands.osMoveBlock("up", m.editor.state.doc.firstChild!.nodeSize));
    await tick();
    expect(m.editor.state.doc.firstChild!.type.name).toBe("table");
    expect(cellsOf(m.editor.state.doc.firstChild!)).toBe(25_000 - 100);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
