// @vitest-environment jsdom
// Inline comment anchors survive remote edits before them (Y relative positions, not offsets).
import "../testing/setup";
import { describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment, ySyncPluginKey } from "@tiptap/y-tiptap";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "./DocEditorImpl";
import { inlineHighlights } from "../highlights";
import { pmSchema } from "../../schema/pm";
import { yFragmentToJSON } from "../../schema/yjson";
import type { AnchorsResolved, CommentSelection, DocEditorApi, DocServices, InlineAnchor, InlineThread } from "../types";

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const doc = { type: "doc", content: [{ type: "paragraph", attrs: { blockId: "p1aaaaaaaa" }, content: [{ type: "text", text: "hello brave new world" }] }] };
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const para = (blockId: string | null, text: string) => ({ type: "paragraph", attrs: { blockId }, content: [{ type: "text", text }] });

type Extra = { comments?: InlineThread[]; readOnly?: boolean; onAnchorsResolved?: (r: AnchorsResolved) => void };

async function mount(ydoc: Y.Doc, extra: Extra = {}) {
  let api: DocEditorApi | null = null;
  const props = {
    ydoc, awareness: new Awareness(ydoc), pageId: "p", readOnly: extra.readOnly ?? false, visible: true, synced: true, user, width: "narrow" as const,
    services: { openLink: () => {} } as unknown as DocServices, toolbarEl: null, onMounted: () => {}, onReady: (a: DocEditorApi) => (api = a),
    onAnchorsResolved: extra.onAnchorsResolved,
  };
  const r = render(<DocEditorImpl {...props} comments={extra.comments} />);
  await flush();
  const setComments = async (list: InlineThread[]) => {
    r.rerender(<DocEditorImpl {...props} comments={list} />);
    await flush();
  };
  const editor = (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
  const select = (from: number, to: number) => act(() => void editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to))));
  const marks = (id: string) => [...r.container.querySelectorAll(`.os-comment[data-thread="${id}"]`)].map((e) => `${e.closest("[data-block-id]")?.getAttribute("data-block-id")}:${e.textContent}`);
  return { r, editor, select, marks, setComments, api: () => api! };
}

/** A server-side write of the whole page: same blockIds and text, every Y item new. */
function rewrite(y: Y.Doc) {
  const frag = y.getXmlFragment("default");
  const json = { type: "doc", content: yFragmentToJSON(frag).content };
  y.transact(() => {
    frag.delete(0, frag.length);
    prosemirrorJSONToYXmlFragment(pmSchema(), json, frag);
  });
}

const frame = async () => {
  await act(async () => new Promise((r) => requestAnimationFrame(() => r(undefined))));
  await flush();
};

const fresh = (from: Y.Doc) => {
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(from));
  return b;
};

describe("inline comment anchors", () => {
  it("decorates the anchored text, follows remote edits, reports clicks", async () => {
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), doc, ydoc.getXmlFragment("default"));
    let api: DocEditorApi | null = null;
    let clicked = "";
    let own = 0;
    ydoc.on("update", (_u: Uint8Array, origin: unknown) => void (origin === ySyncPluginKey && (own += 1)));
    const props = {
      ydoc, awareness: new Awareness(ydoc), pageId: "p", readOnly: true, visible: true, synced: true, user, width: "narrow" as const,
      services: {} as DocServices, toolbarEl: null, onMounted: () => {}, onReady: (a: DocEditorApi) => (api = a), onCommentClick: (id: string) => (clicked = id),
    };
    const r = render(<DocEditorImpl {...props} />);
    await flush();
    const view = (r.container.querySelector(".ProseMirror") as unknown as { editor: { view: import("@tiptap/pm/view").EditorView } }).editor.view;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 7, 12)));
    const anchor = api!.addInlineCommentAnchor();
    expect(anchor?.quote).toBe("brave");
    const threads: InlineThread[] = [{ id: "t1", anchor: anchor!, resolved: false }];
    r.rerender(<DocEditorImpl {...props} comments={threads} activeThread="t1" />);
    await flush();
    const mark = () => r.container.querySelector('.os-comment[data-thread="t1"]');
    expect(mark()?.textContent).toBe("brave");
    expect(mark()?.classList.contains("is-active")).toBe(true);

    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
    const para = peer.getXmlFragment("default").get(0) as Y.XmlElement;
    (para.get(0) as Y.XmlText).insert(0, "oh ");
    await act(async () => Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(ydoc))));
    await flush();
    expect(view.state.doc.textContent).toBe("oh hello brave new world");
    expect(mark()?.textContent).toBe("brave");

    view.someProp("handleClick", (f) => f(view, 11, new MouseEvent("click")));
    expect(clicked).toBe("t1");
    r.rerender(<DocEditorImpl {...props} comments={[{ ...threads[0]!, resolved: true }]} activeThread={null} />);
    await flush();
    expect(mark()).toBeNull();
    // A read-only (comment-level) reader's anchors and highlights change nothing in the shared doc.
    expect(own).toBe(0);
    r.unmount();
  });

  it("Mod-Alt-M on a read-only DOM selection sends anchor, text and blockIds to onCommentSelection", async () => {
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), doc, ydoc.getXmlFragment("default"));
    const sent: CommentSelection[] = [];
    const props = {
      ydoc, awareness: new Awareness(ydoc), pageId: "p", readOnly: true, visible: true, synced: true, user, width: "narrow" as const,
      services: {} as DocServices, toolbarEl: null, onMounted: () => {}, onCommentSelection: (s: CommentSelection) => void sent.push(s),
    };
    const r = render(<DocEditorImpl {...props} />);
    await flush();
    const text = r.container.querySelector(".ProseMirror p")!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 6);
    range.setEnd(text, 11);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    const key = () => new KeyboardEvent("keydown", { key: "µ", code: "KeyM", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
    const e = key();
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(sent.length).toBe(1);
    expect(sent[0]!.text).toBe("brave");
    expect(sent[0]!.anchor.quote).toBe("brave");
    expect(sent[0]!.blockIds).toEqual(["p1aaaaaaaa"]);
    document.getSelection()!.removeAllRanges();
    const idle = key();
    window.dispatchEvent(idle);
    expect(idle.defaultPrevented).toBe(false);
    expect(sent.length).toBe(1);
    r.unmount();
  });

  // y-sync re-creates the Y elements for these (type change = delete + insert, same-type move = text diff of the
  // siblings), so the positions alone pointed at deleted text, or at the same words in the other block (twin).
  it("anchors survive Turn into, Move, Delete + Undo and a whole-page rewrite, for a fresh client and DocStatic", async () => {
    const two = { type: "doc", content: [para("p1aaaaaaaa", "alpha words here"), para("p2aaaaaaaa", "bravo other text")] };
    const twin = { type: "doc", content: [para("p1aaaaaaaa", "alpha words here"), para("p2aaaaaaaa", "alpha words there")] };
    const twice = { type: "doc", content: [para("p1aaaaaaaa", "alpha words and words"), para("p2aaaaaaaa", "bravo")] };
    const heading = (ed: Editor) => void ed.commands.osTurnInto("heading", { level: 2 });
    const words = ["p1aaaaaaaa:words", "p1aaaaaaaa 6-11"];
    const cases: { name: string; doc?: object; sel?: [number, number]; op: (ed: Editor, y: Y.Doc) => void; want?: string[] }[] = [
      { name: "heading", op: heading },
      { name: "bullets", op: (ed) => void ed.commands.osTurnInto("bulletList") },
      { name: "panel", op: (ed) => void ed.commands.osTurnInto("panel", { kind: "info" }) },
      { name: "move down", op: (ed) => void ed.commands.osMoveBlock("down") },
      { name: "move down (twin)", doc: twin, op: (ed) => void ed.commands.osMoveBlock("down") },
      { name: "delete + undo", op: (ed) => void (ed.commands.osDeleteBlock() && ed.commands.undo()) },
      { name: "second of two", doc: twice, sel: [17, 22], op: heading, want: ["p1aaaaaaaa:words", "p1aaaaaaaa 16-21"] },
      { name: "typo fixed inside", op: (ed) => void ed.commands.insertContentAt({ from: 8, to: 9 }, "0"), want: ["p1aaaaaaaa:w0rds", "p1aaaaaaaa 6-11"] },
      { name: "server rewrite", op: (_ed, y) => rewrite(y) },
      { name: "split inside", op: (ed) => void ed.chain().setTextSelection(9).splitBlock().run(), want: ["p1aaaaaaaa:wo", "p1aaaaaaaa 6-8"] },
    ];
    const seen: Record<string, unknown> = {};
    for (const c of cases) {
      const a = new Y.Doc();
      prosemirrorJSONToYXmlFragment(pmSchema(), c.doc ?? two, a.getXmlFragment("default"));
      const A = await mount(a);
      A.select(...(c.sel ?? [7, 12]));
      const anchor = A.api().addInlineCommentAnchor()!;
      expect([Object.keys(anchor).sort(), Object.values(anchor).includes(null), anchor.blockId]).toEqual([["blockId", "end", "offset", "quote", "start"], false, "p1aaaaaaaa"]);
      const thread = { id: "t", anchor, resolved: false };
      await A.setComments([thread]);
      A.select(3, 3);
      act(() => c.op(A.editor, a));
      await frame();
      const b = fresh(a);
      const B = await mount(b, { comments: [thread] });
      const own = A.marks("t");
      seen[c.name] = [...B.marks("t"), ...inlineHighlights(b.getXmlFragment("default"), [thread]).map((h) => `${h.blockId} ${h.from}-${h.to}`), ...(own.join() === B.marks("t").join() ? [] : own)];
      A.r.unmount();
      B.r.unmount();
    }
    expect(seen).toEqual(Object.fromEntries(cases.map((c) => [c.name, c.want ?? words])));
  });

  it("onAnchorsResolved: once after the first resolve, not on unrelated typing, again when a thread is orphaned and back", async () => {
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content: [para("p1aaaaaaaa", "alpha words here"), para("p2aaaaaaaa", "bravo other text")] }, ydoc.getXmlFragment("default"));
    const calls: AnchorsResolved[] = [];
    const imported = (quote: string, blockId?: string): InlineAnchor => ({ start: null, end: null, quote, ...(blockId ? { blockId } : {}) });
    const threads: InlineThread[] = [
      { id: "t1", anchor: imported("words", "p1aaaaaaaa"), resolved: false },
      { id: "t2", anchor: imported("nowhere"), resolved: false },
      { id: "t3", anchor: imported("other"), resolved: true },
    ];
    const E = await mount(ydoc, { comments: threads, onAnchorsResolved: (r) => void calls.push(r) });
    await frame();
    expect(calls).toEqual([{ placed: ["t1", "t3"], orphaned: ["t2"] }]);
    act(() => void E.editor.view.dispatch(E.editor.state.tr.insertText("so ", E.editor.state.doc.child(0).nodeSize + 1)));
    await frame();
    expect(calls.length).toBe(1);
    E.select(3, 3);
    act(() => void E.editor.commands.osDeleteBlock());
    await frame();
    act(() => void E.editor.commands.undo());
    await frame();
    expect(calls.slice(1)).toEqual([{ placed: ["t3"], orphaned: ["t1", "t2"] }, { placed: ["t1", "t3"], orphaned: ["t2"] }]);
    // The commented words replaced by others: an empty range, no quote to find, orphaned; undo brings it back. (y-sync
    // diffs text: "terms" would keep the final "s" item, so the range would live on, drawn on "terms".)
    E.select(7, 12);
    await E.setComments([{ id: "t4", anchor: E.api().addInlineCommentAnchor()!, resolved: false }]);
    await frame();
    act(() => void E.editor.view.dispatch(E.editor.state.tr.insertText("XYZ")));
    await frame();
    while (!E.editor.state.doc.textContent.includes("words") && E.editor.commands.undo()) await frame();
    await frame();
    expect(calls.slice(3)).toEqual([{ placed: ["t4"], orphaned: [] }, { placed: [], orphaned: ["t4"] }, { placed: ["t4"], orphaned: [] }]);
    E.r.unmount();
  });

  it("draws imported (no positions) and quote-only anchors, not an ambiguous quote; a long quote is clipped to the caps", async () => {
    const long = "0123456789".repeat(250);
    const ydoc = new Y.Doc();
    const content = [para("p1aaaaaaaa", "alpha brave words here"), para("p2aaaaaaaa", "words again, here"), para(null, long)];
    prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content }, ydoc.getXmlFragment("default"));
    const E = await mount(ydoc, { readOnly: true });
    const p3 = E.editor.state.doc.child(0).nodeSize + E.editor.state.doc.child(1).nodeSize + 1;
    E.select(p3, p3 + long.length);
    const clipped = E.api().addInlineCommentAnchor()!;
    // No blockId there: the keys are omitted (never null), and the clipped quote matches the positions as a prefix.
    expect([clipped.quote.length, clipped.quote === long.slice(0, 2000), JSON.stringify(clipped).length <= 8192]).toEqual([2000, true, true]);
    expect(Object.keys(clipped).sort()).toEqual(["end", "quote", "start"]);
    const imported = (quote: string, blockId?: string): InlineAnchor => ({ start: null, end: null, quote, ...(blockId ? { blockId } : {}) });
    const threads: InlineThread[] = [
      { id: "imp", anchor: imported("words", "p2aaaaaaaa"), resolved: false },
      { id: "only", anchor: imported("brave"), resolved: false },
      { id: "amb", anchor: imported("here"), resolved: false },
      { id: "gone", anchor: imported("words", "p9aaaaaaaa"), resolved: false },
      { id: "long", anchor: clipped, resolved: false },
    ];
    await E.setComments(threads);
    const drawn = threads.map((t) => [t.id, E.marks(t.id).join("|")]);
    expect(drawn).toEqual([["imp", "p2aaaaaaaa:words"], ["only", "p1aaaaaaaa:brave"], ["amb", ""], ["gone", ""], ["long", `undefined:${long}`]]);
    E.r.unmount();
  });
});
