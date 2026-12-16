// @vitest-environment jsdom
// Cut → paste is how people move text: a paste keeps a blockId only if this view's own last cut removed it and no
// block holds it now, so comments stay attached. Copy, a second paste, outside slices and other pages get new ids.
import "../testing/setup";
import { beforeAll, describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "./DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import { loadKit } from "./paste/lazy";
import type { AnchorsResolved, DocEditorApi, DocServices, InlineThread } from "../types";

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const frame = async () => {
  await act(async () => new Promise((r) => requestAnimationFrame(() => r(undefined))));
  await flush();
};
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const para = (blockId: string, text: string) => ({ type: "paragraph", attrs: { blockId }, content: text ? [{ type: "text", text }] : [] });
// The commented words appear twice: placement by quote alone would be ambiguous (orphaned), only the blockId holds it.
const START = { type: "doc", content: [para("p1aaaaaaaa", "intro"), para("p2aaaaaaaa", "moved words here"), para("p3aaaaaaaa", "moved words here"), para("p4aaaaaaaa", "end"), para("p5aaaaaaaa", "")] };

async function mount(ydoc: Y.Doc, comments?: InlineThread[]) {
  let api: DocEditorApi | null = null;
  const reports: AnchorsResolved[] = [];
  const props = {
    ydoc, awareness: new Awareness(ydoc), pageId: "p", readOnly: false, visible: true, synced: true, user, width: "narrow" as const,
    services: { openLink: () => {} } as unknown as DocServices, toolbarEl: null, onMounted: () => {}, onReady: (a: DocEditorApi) => (api = a),
    onAnchorsResolved: (r: AnchorsResolved) => void reports.push(r),
  };
  const r = render(<DocEditorImpl {...props} comments={comments} />);
  await flush();
  const editor = (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
  const setComments = async (list: InlineThread[]) => {
    r.rerender(<DocEditorImpl {...props} comments={list} />);
    await frame();
  };
  const marks = (id: string) => [...r.container.querySelectorAll(`.os-comment[data-thread="${id}"]`)].map((e) => `${e.closest("[data-block-id]")?.getAttribute("data-block-id")}:${e.textContent}`);
  return { r, editor, api: () => api!, setComments, marks, placed: () => reports.at(-1)?.placed ?? [] };
}

/** Two clients of one page, every update relayed both ways. */
function pairDocs() {
  const a = new Y.Doc();
  prosemirrorJSONToYXmlFragment(pmSchema(), START, a.getXmlFragment("default"));
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  a.on("update", (u: Uint8Array, o: unknown) => o !== "relay" && Y.applyUpdate(b, u, "relay"));
  b.on("update", (u: Uint8Array, o: unknown) => o !== "relay" && Y.applyUpdate(a, u, "relay"));
  return { a, b };
}

const blockPos = (ed: Editor, id: string) => {
  let at = -1;
  ed.state.doc.forEach((n, pos) => void (n.attrs.blockId === id && at < 0 && (at = pos)));
  return at;
};
const ids = (ed: Editor) => {
  const out: string[] = [];
  ed.state.doc.forEach((n) => void out.push(`${n.attrs.blockId}:${n.textContent}`));
  return out;
};

/** A clipboard event through ProseMirror's own handlers; returns what a cut or copy put on the clipboard. */
async function clip(ed: Editor, type: "cut" | "copy" | "paste", data: Record<string, string> = {}) {
  const store = { ...data };
  const e = new Event(type, { bubbles: true, cancelable: true });
  const dt = { types: Object.keys(store), getData: (t: string) => store[t] ?? "", setData: (t: string, v: string) => void (store[t] = v), clearData: () => Object.keys(store).forEach((k) => delete store[k]), files: [], items: [] };
  Object.defineProperty(e, "clipboardData", { value: dt });
  await act(async () => void ed.view.dom.dispatchEvent(e));
  await flush();
  return store;
}
const selectBlock = (ed: Editor, id: string) => act(() => void ed.view.dispatch(ed.state.tr.setSelection(NodeSelection.create(ed.state.doc, blockPos(ed, id)))));
const caretIn = (ed: Editor, id: string) => act(() => void ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, blockPos(ed, id) + 1))));

beforeAll(() => loadKit());

describe("cut → paste keeps blockIds (and so comments); everything else gets new ones", () => {
  it("a cut paragraph pasted elsewhere keeps its id; its comment stays placed on both clients; a second paste mints", async () => {
    const { a, b } = pairDocs();
    const A = await mount(a);
    act(() => void A.editor.view.dispatch(A.editor.state.tr.setSelection(TextSelection.create(A.editor.state.doc, blockPos(A.editor, "p2aaaaaaaa") + 7, blockPos(A.editor, "p2aaaaaaaa") + 12))));
    const thread: InlineThread = { id: "t1", anchor: A.api().addInlineCommentAnchor()!, resolved: false };
    expect(thread.anchor.blockId).toBe("p2aaaaaaaa");
    await A.setComments([thread]);
    const B = await mount(b, [thread]);
    await frame();
    expect([A.marks("t1"), B.marks("t1")]).toEqual([["p2aaaaaaaa:words"], ["p2aaaaaaaa:words"]]);

    selectBlock(A.editor, "p2aaaaaaaa");
    const cut = await clip(A.editor, "cut");
    expect(ids(A.editor)).not.toContain("p2aaaaaaaa:moved words here");
    caretIn(A.editor, "p5aaaaaaaa");
    await clip(A.editor, "paste", cut);
    await frame();
    expect(ids(A.editor).filter((s) => s.startsWith("p2aaaaaaaa"))).toEqual(["p2aaaaaaaa:moved words here"]);
    expect(ids(A.editor).indexOf("p2aaaaaaaa:moved words here")).toBeGreaterThan(ids(A.editor).indexOf("p4aaaaaaaa:end"));
    expect(ids(B.editor)).toEqual(ids(A.editor));
    await A.setComments([thread]);
    await B.setComments([thread]);
    expect([A.marks("t1"), B.marks("t1"), A.placed(), B.placed()]).toEqual([["p2aaaaaaaa:words"], ["p2aaaaaaaa:words"], ["t1"], ["t1"]]);

    caretIn(A.editor, "p4aaaaaaaa");
    await clip(A.editor, "paste", cut);
    const copies = ids(A.editor).filter((s) => s.endsWith(":moved words here"));
    expect(copies).toHaveLength(3);
    expect(copies.filter((s) => s.startsWith("p2aaaaaaaa"))).toHaveLength(1);
    expect(new Set(ids(A.editor).map((s) => s.split(":")[0])).size).toBe(ids(A.editor).length);
    A.r.unmount();
    B.r.unmount();
  });

  it("copy (the original stays) mints; an outside slice carrying a remembered id that exists again mints", async () => {
    const { a } = pairDocs();
    const A = await mount(a);
    selectBlock(A.editor, "p2aaaaaaaa");
    const copied = await clip(A.editor, "copy");
    caretIn(A.editor, "p5aaaaaaaa");
    await clip(A.editor, "paste", copied);
    expect(ids(A.editor).filter((s) => s.startsWith("p2aaaaaaaa"))).toHaveLength(1);

    selectBlock(A.editor, "p3aaaaaaaa");
    const cut = await clip(A.editor, "cut");
    caretIn(A.editor, "p4aaaaaaaa");
    await clip(A.editor, "paste", cut);
    expect(ids(A.editor).filter((s) => s.startsWith("p3aaaaaaaa"))).toHaveLength(1);
    const fake = `<meta charset="utf-8"><div data-pm-slice="0 0 []"><p data-block-id="p3aaaaaaaa">foreign</p></div>`;
    caretIn(A.editor, "p1aaaaaaaa");
    await clip(A.editor, "paste", { "text/html": fake, "text/plain": "foreign" });
    expect(ids(A.editor).filter((s) => s.startsWith("p3aaaaaaaa"))).toEqual(["p3aaaaaaaa:moved words here"]);
    expect(ids(A.editor).some((s) => s.endsWith("foreign"))).toBe(true);
    A.r.unmount();
  });

  it("a slice cut from another page never keeps its ids", async () => {
    const { a } = pairDocs();
    const other = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content: [para("q1aaaaaaaa", "other page"), para("q2aaaaaaaa", "")] }, other.getXmlFragment("default"));
    const A = await mount(a);
    const O = await mount(other);
    selectBlock(A.editor, "p2aaaaaaaa");
    const cut = await clip(A.editor, "cut");
    caretIn(O.editor, "q2aaaaaaaa");
    await clip(O.editor, "paste", cut);
    const landed = ids(O.editor).filter((s) => s.endsWith(":moved words here"));
    expect(landed).toHaveLength(1);
    expect(landed[0]!.startsWith("p2aaaaaaaa")).toBe(false);
    A.r.unmount();
    O.r.unmount();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
