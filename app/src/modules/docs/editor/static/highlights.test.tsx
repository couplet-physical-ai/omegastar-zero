// @vitest-environment jsdom
// Comment highlights on DocStatic (view-level readers) match the editor's anchors: same text, same tint classes, the
// shortest thread wins a click; the Yjs mapper turns stored anchors into per-textblock ranges.
import "../testing/setup";
import { describe, expect, it } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { TextSelection } from "@tiptap/pm/state";
import { DocStatic } from "../DocStatic";
import DocEditorImpl from "../impl/DocEditorImpl";
import { inlineHighlights } from "../highlights";
import { clipQuote } from "../anchors";
import { pmSchema } from "../../schema/pm";
import type { DocEditorApi, DocServices, InlineAnchor, InlineThread } from "../types";

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const p = (blockId: string, content: unknown[]) => ({ type: "paragraph", attrs: { blockId }, content });
const t = (text: string, marks?: unknown[]) => (marks ? { type: "text", text, marks } : { type: "text", text });
const doc = {
  type: "doc",
  content: [
    p("p1aaaaaaaa", [t("hello "), t("brave", [{ type: "bold" }]), t(" new "), { type: "mention", attrs: { id: "0198a4c2-5b7e-7d3f-9a1b-2c3d4e5f6a71", label: "Ada" } }, t(" world")]),
    { type: "panel", attrs: { blockId: "pn1aaaaaaa", kind: "info", emoji: null }, content: [p("p2aaaaaaaa", [t("inside the panel")])] },
    p("p3aaaaaaaa", [t("last line here")]),
  ],
};
const texts = (root: Element) => [...root.querySelectorAll(".os-comment")].map((e) => e.textContent).join("|");

const imported = (quote: string, blockId?: string): InlineAnchor => ({ start: null, end: null, quote, ...(blockId ? { blockId } : {}) });
const frame = () => act(async () => new Promise((r) => requestAnimationFrame(() => r(undefined))));

describe("DocStatic highlights", () => {
  it("splits text across marks, merges overlaps onto one element (as ProseMirror does), clicks report the shortest", () => {
    const clicked: string[] = [];
    const hl = [
      { blockId: "p1aaaaaaaa", from: 3, to: 16, threadId: "long" },
      { blockId: "p1aaaaaaaa", from: 6, to: 11, threadId: "short" },
    ];
    const r = render(<DocStatic doc={doc} width="narrow" highlights={hl} onHighlightClick={(id) => clicked.push(id)} />);
    const para = r.container.querySelector("p")!;
    expect(para.textContent).toBe("hello brave new @Ada world");
    const short = para.querySelector('[data-thread="short"]')!;
    expect(short.textContent).toBe("brave");
    expect(short.className).toBe("os-comment os-comment");
    expect(short.closest("strong")).not.toBeNull();
    expect(texts(para)).toBe("lo |brave| new ");
    fireEvent.click(short);
    fireEvent.click(para.querySelector('[data-thread="long"]')!);
    expect(clicked).toEqual(["short", "long"]);
    r.unmount();
  });

  it("resolved threads draw only while active, with the editor's classes", () => {
    const hl = [{ blockId: "p3aaaaaaaa", from: 0, to: 4, threadId: "r", resolved: true }];
    const r = render(<DocStatic doc={doc} width="narrow" highlights={hl} />);
    expect(r.container.querySelector(".os-comment")).toBeNull();
    r.rerender(<DocStatic doc={doc} width="narrow" highlights={hl} activeThread="r" />);
    expect(r.container.querySelector(".os-comment")?.className).toBe("os-comment is-active is-resolved");
    r.unmount();
  });

  it("inlineHighlights maps stored anchors with Yjs alone, and DocStatic draws what the editor draws", async () => {
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), doc, ydoc.getXmlFragment("default"));
    let api: DocEditorApi | null = null;
    const props = { ydoc, awareness: new Awareness(ydoc), pageId: "p", readOnly: true, visible: true, synced: true, user, width: "narrow" as const, services: {} as DocServices, toolbarEl: null, onMounted: () => {}, onReady: (a: DocEditorApi) => (api = a) };
    const l = render(<DocEditorImpl {...props} />);
    await flush();
    const view = (l.container.querySelector(".ProseMirror") as unknown as { editor: { view: import("@tiptap/pm/view").EditorView } }).editor.view;
    const anchor = (from: number, to: number) => {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
      return api!.addInlineCommentAnchor()!;
    };
    const p1 = 1;
    const threads: InlineThread[] = [
      { id: "a", anchor: anchor(p1 + 7, p1 + 11), resolved: false },
      { id: "b", anchor: anchor(p1 + 13, p1 + 21), resolved: false },
      { id: "c", anchor: anchor(p1 + 20, view.state.doc.content.size - 3), resolved: false },
    ];
    l.rerender(<DocEditorImpl {...props} comments={threads} />);
    await flush();
    const hl = inlineHighlights(ydoc.getXmlFragment("default"), threads);
    expect(hl).toEqual([
      { blockId: "p1aaaaaaaa", from: 7, to: 11, threadId: "a" },
      { blockId: "p1aaaaaaaa", from: 13, to: 21, threadId: "b" },
      { blockId: "p1aaaaaaaa", from: 20, to: 23, threadId: "c" },
      { blockId: "p2aaaaaaaa", from: 0, to: 16, threadId: "c" },
      { blockId: "p3aaaaaaaa", from: 0, to: 12, threadId: "c" },
    ]);
    const s = render(<DocStatic doc={doc} width="narrow" highlights={hl} />);
    const live = view.dom as HTMLElement;
    expect(texts(s.container)).toBe(texts(live));
    expect(texts(s.container)).toContain("rave");
    s.unmount();
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
    ((peer.getXmlFragment("default").get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "oh ");
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(ydoc)));
    expect(inlineHighlights(ydoc.getXmlFragment("default"), threads.slice(0, 1))).toEqual([{ blockId: "p1aaaaaaaa", from: 10, to: 14, threadId: "a" }]);
    l.unmount();
  });

  it("maps imported, quote-only and clipped anchors with Yjs alone, and follows later edits", () => {
    const long = Array.from({ length: 3000 }, (_, i) => String.fromCharCode(0x4e00 + i)).join("");
    const ydoc = new Y.Doc();
    const content = [p("p1aaaaaaaa", [t("alpha brave words here")]), p("p2aaaaaaaa", [t("words again, here")]), { type: "paragraph", content: [t(long)] }];
    prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content }, ydoc.getXmlFragment("default"));
    const frag = ydoc.getXmlFragment("default");
    const quote = clipQuote(long);
    expect([quote.length, new TextEncoder().encode(quote).length <= 6144, clipQuote("a" + "😀".repeat(1500)).length]).toEqual([2000, true, 1999]);
    const threads: InlineThread[] = [
      { id: "imp", anchor: imported("words", "p2aaaaaaaa"), resolved: false },
      { id: "only", anchor: imported("brave"), resolved: false },
      { id: "amb", anchor: imported("here"), resolved: false },
      { id: "gone", anchor: imported("words", "p9aaaaaaaa"), resolved: false },
      { id: "clip", anchor: imported(quote, "p9aaaaaaaa"), resolved: false },
    ];
    const ranges = () => inlineHighlights(frag, threads).map((h) => `${h.threadId} ${h.blockId} ${h.from}-${h.to}`);
    // The clipped quote is found in a block without blockId: an empty entry still counts it placed for DocStatic.
    expect(ranges()).toEqual(["imp p2aaaaaaaa 0-5", "only p1aaaaaaaa 6-11", "clip  0-0"]);
    (frag.get(2) as Y.XmlElement).setAttribute("blockId", "p3aaaaaaaa");
    const p2 = () => (frag.get(1) as Y.XmlElement).get(0) as Y.XmlText;
    p2().insert(0, "see ");
    expect(ranges()).toEqual(["imp p2aaaaaaaa 4-9", "only p1aaaaaaaa 6-11", "clip p3aaaaaaaa 0-2000"]);
    p2().delete(p2().length - 6, 6);
    expect(ranges()).toEqual(["imp p2aaaaaaaa 4-9", "only p1aaaaaaaa 6-11", "amb p1aaaaaaaa 18-22", "clip p3aaaaaaaa 0-2000"]);
    // Two "words" in one block: the offset picks one; without an offset (imported), the first.
    ((frag.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(22, " and words");
    const second = { start: null, end: null, quote: "words", blockId: "p1aaaaaaaa", offset: 26 };
    const twice = inlineHighlights(frag, [{ id: "s", anchor: second, resolved: false }, { id: "f", anchor: { ...second, offset: null }, resolved: false }]);
    expect(twice.map((h) => `${h.threadId} ${h.from}-${h.to}`)).toEqual(["s 27-32", "f 12-17"]);
  });

  it("DocStatic reports placed and orphaned threads once, then only when a set changes; resolved threads count too", async () => {
    const calls: unknown[] = [];
    const hl = [{ blockId: "p3aaaaaaaa", from: 0, to: 4, threadId: "r", resolved: true }];
    const props = { doc, width: "narrow" as const, threads: ["r", "x"], onAnchorsResolved: (r: unknown) => void calls.push(r) };
    const r = render(<DocStatic {...props} highlights={hl} />);
    await frame();
    r.rerender(<DocStatic {...props} highlights={[...hl]} />);
    await frame();
    r.rerender(<DocStatic {...props} highlights={[]} />);
    await frame();
    expect(calls).toEqual([{ placed: ["r"], orphaned: ["x"] }, { placed: [], orphaned: ["r", "x"] }]);
    r.unmount();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
