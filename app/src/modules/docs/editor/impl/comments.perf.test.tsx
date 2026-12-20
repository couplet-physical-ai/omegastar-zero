// @vitest-environment jsdom
// Typing on a large page with many inline comments: a keystroke resolves again only the threads whose text it could
// move. The report and the drawn comments stay what a full resolve gives.
// The page has 600 paragraphs and 200 threads, found by positions, by blockId and quote, or by quote alone.
import "../testing/setup";
import { describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "./DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import type { AnchorsResolved, DocServices, InlineAnchor, InlineThread } from "../types";

// Every resolve of a thread's anchor, counted (the editor's decorations and its report both resolve through it).
const count = vi.hoisted(() => ({ resolves: 0 }));
vi.mock("../anchors", async (orig) => {
  const real = await orig<typeof import("../anchors")>();
  return { ...real, anchorSpans: (...a: Parameters<typeof real.anchorSpans>) => ((count.resolves += 1), real.anchorSpans(...a)) };
});

const BLOCKS = 600;
const THREADS = 200;
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const id = (i: number) => `b${String(i).padStart(9, "0")}`;
const textOf = (i: number) => `Paragraph ${i} says what applies here, item ${i} of the list.`;

/** Main-thread time spent in animation-frame callbacks (where the report resolves threads), for the log line. */
const rafTime = { ms: 0 };
const raf = globalThis.requestAnimationFrame;
globalThis.requestAnimationFrame = (cb) =>
  raf((t) => {
    const t0 = performance.now();
    cb(t);
    rafTime.ms += performance.now() - t0;
  });

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const frame = async () => {
  await act(async () => new Promise((r) => requestAnimationFrame(() => r(undefined))));
  await flush();
};

/** Thread i sits in paragraph 3i: by positions (i % 3 = 0), by blockId and quote (1), or by its quote alone (2).
 *  Every tenth (i % 10 = 9) is resolved. */
function threadsOn(ydoc: Y.Doc): InlineThread[] {
  const frag = ydoc.getXmlFragment("default");
  return Array.from({ length: THREADS }, (_, i): InlineThread => {
    const n = 3 * i;
    const quote = `item ${n} of`;
    const offset = textOf(n).indexOf(quote);
    const text = (frag.get(n) as Y.XmlElement).get(0) as Y.XmlText;
    const pos = (k: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, k));
    const anchor: InlineAnchor =
      i % 3 === 0 ? { start: pos(offset), end: pos(offset + quote.length), quote, blockId: id(n), offset }
      : i % 3 === 1 ? { start: null, end: null, quote, blockId: id(n), offset }
      : { start: null, end: null, quote };
    return { id: `t${i}`, anchor, resolved: i % 10 === 9 };
  });
}

function pageDoc(): Y.Doc {
  const ydoc = new Y.Doc();
  const content = Array.from({ length: BLOCKS }, (_, i) => ({ type: "paragraph", attrs: { blockId: id(i) }, content: [{ type: "text", text: textOf(i) }] }));
  prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content }, ydoc.getXmlFragment("default"));
  return ydoc;
}

async function mount(ydoc: Y.Doc, comments: InlineThread[]) {
  const reports: AnchorsResolved[] = [];
  const props = {
    ydoc, awareness: new Awareness(ydoc), pageId: "p", readOnly: false, visible: true, synced: true, user, width: "narrow" as const,
    services: { openLink: () => {} } as unknown as DocServices, toolbarEl: null, onMounted: () => {}, onReady: () => {},
    onAnchorsResolved: (r: AnchorsResolved) => void reports.push(r), comments,
  };
  const r = render(<DocEditorImpl {...props} />);
  await flush();
  await frame();
  const editor = (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor;
  /** Every drawn comment: thread, block and text, in document order. */
  const marks = () => [...r.container.querySelectorAll(".os-comment")].map((e) => `${e.getAttribute("data-thread")}@${e.closest("[data-block-id]")?.getAttribute("data-block-id")}:${e.textContent}`);
  return { r, editor, reports, marks };
}

/** The editor position at `offset` into paragraph `n`'s text. */
function at(ed: Editor, n: number, offset: number): number {
  let pos = 0;
  for (let i = 0; i < n; i += 1) pos += ed.state.doc.child(i).nodeSize;
  return pos + 1 + offset;
}

const last = (rs: AnchorsResolved[]) => rs[rs.length - 1]!;
const sorted = (r: AnchorsResolved) => ({ placed: [...r.placed].toSorted(), orphaned: [...r.orphaned].toSorted() });

describe("inline comments while typing on a large page", () => {
  it("a keystroke away from every thread resolves none; one inside a thread's text resolves that thread only", async () => {
    const ydoc = pageDoc();
    const E = await mount(ydoc, threadsOn(ydoc));
    expect(sorted(last(E.reports)).orphaned).toEqual([]);
    // Paragraph 301 holds no thread (threads sit in every third one).
    act(() => void E.editor.view.dispatch(E.editor.state.tr.setSelection(TextSelection.create(E.editor.state.doc, at(E.editor, 301, 4)))));
    await frame();
    const per: number[] = [];
    rafTime.ms = 0;
    for (let i = 0; i < 20; i += 1) {
      count.resolves = 0;
      act(() => void E.editor.view.dispatch(E.editor.state.tr.insertText("x")));
      await frame();
      per.push(count.resolves);
    }
    const ms = rafTime.ms;
    // Into thread 100's paragraph (300, by blockId and quote): only its own resolve.
    act(() => void E.editor.view.dispatch(E.editor.state.tr.setSelection(TextSelection.create(E.editor.state.doc, at(E.editor, 300, 2)))));
    await frame();
    count.resolves = 0;
    act(() => void E.editor.view.dispatch(E.editor.state.tr.insertText("y")));
    await frame();
    const inThread = count.resolves;
    process.stderr.write(`[comments-keystroke] threads=${THREADS} blocks=${BLOCKS} resolves/key=${per.join(",")} inThread=${inThread} frame ms/key=${(ms / 20).toFixed(2)}\n`);
    expect(per).toEqual(Array(20).fill(0));
    expect(inThread).toBe(1);
    E.r.unmount();
  });

  it("a remote keystroke redraws only the threads in the text it changed, and draws what a full redraw does", async () => {
    const ydoc = pageDoc();
    const threads = threadsOn(ydoc);
    const E = await mount(ydoc, threads);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
    peer.on("update", (u: Uint8Array) => act(() => Y.applyUpdate(ydoc, u)));
    const pfrag = peer.getXmlFragment("default");
    const typeAt = (n: number, offset: number, text: string) => ((pfrag.get(n) as Y.XmlElement).get(0) as Y.XmlText).insert(offset, text);
    // The draw at mount came before the editor held its anchor cache: the first remote edit draws every thread.
    typeAt(301, 0, "r");
    await frame();
    const per: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      count.resolves = 0;
      typeAt(301, 5 + i, "r");
      await frame();
      per.push(count.resolves);
    }
    // Into a positions thread's quote (t102, paragraph 306), into a quote-only thread's (t2, paragraph 6), and in two
    // blocks at once.
    count.resolves = 0;
    typeAt(306, textOf(306).indexOf("item 306 of") + 5, "#");
    await frame();
    const inThread = count.resolves;
    typeAt(6, textOf(6).indexOf("item 6 of") + 5, "#");
    await frame();
    peer.transact(() => void (typeAt(30, 0, "Both: "), typeAt(330, 0, "Both: ")));
    await frame();
    process.stderr.write(`[comments-remote] threads=${THREADS} blocks=${BLOCKS} resolves/key=${per.join(",")} inThread=${inThread}\n`);
    expect(per).toEqual(Array(20).fill(0));
    // That thread only: drawn again, and checked again for the report.
    expect(inThread).toBe(2);
    const mine = { report: sorted(last(E.reports)), marks: E.marks() };
    E.r.unmount();
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(ydoc));
    const F = await mount(copy, threads);
    expect(mine).toEqual({ report: sorted(last(F.reports)), marks: F.marks() });
    expect(mine.marks.filter((m) => m.startsWith("t102@"))).toEqual(["t102@b000000306:item #306 of"]);
    expect(mine.report.orphaned).toEqual(["t2"]);
    F.r.unmount();
  });

  it("the report and the drawn comments match a full resolve after typing that moves, orphans and finds threads", async () => {
    const ydoc = pageDoc();
    const threads = threadsOn(ydoc);
    const E = await mount(ydoc, threads);
    const type = async (n: number, offset: number, text: string, del = 0) => {
      const from = at(E.editor, n, offset);
      act(() => void E.editor.view.dispatch(E.editor.state.tr.insertText(text, from, from + del)));
      await frame();
    };
    // Typing before a positions thread inside its block (it moves), and inside its quote (it follows).
    await type(0, 0, "Now: ");
    await type(0, 20, "really ");
    // A blockId + quote thread (t1, paragraph 3) loses its quote: orphaned. Then the words come back: placed again.
    const q1 = textOf(3).indexOf("item 3 of");
    await type(3, q1, "", "item 3 of".length);
    expect(last(E.reports).orphaned).toContain("t1");
    await type(3, q1, "item 3 of");
    expect(last(E.reports).orphaned).not.toContain("t1");
    // A quote-only thread (t2, "item 6 of") becomes ambiguous when the same words are typed into another paragraph,
    // and unique again when they go.
    const end = textOf(400).length;
    await type(400, end, " item 6 of");
    expect(last(E.reports).orphaned).toContain("t2");
    await type(400, end, "", " item 6 of".length);
    expect(last(E.reports).orphaned).not.toContain("t2");
    // A quote-only thread (t5, "item 15 of") loses one word in its paragraph: orphaned.
    await type(15, textOf(15).indexOf("15 of"), "", 2);
    expect(last(E.reports).orphaned).toContain("t5");
    const mine = { report: sorted(last(E.reports)), marks: E.marks() };
    E.r.unmount();
    // A fresh editor on the same text resolves every thread from scratch.
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(ydoc));
    const F = await mount(copy, threads);
    expect(mine).toEqual({ report: sorted(last(F.reports)), marks: F.marks() });
    expect(mine.marks.length).toBeGreaterThan(150);
    F.r.unmount();
  });
});
