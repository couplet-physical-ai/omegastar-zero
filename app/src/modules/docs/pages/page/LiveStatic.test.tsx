// @vitest-environment jsdom
// The view-level body: the static renderer following the live Y.Doc, unchanged blocks reused, outline and jumps.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { yFragmentToJSON } from "../../schema/yjson";
import { DocStatic } from "../../editor/static";
import type { DocEditorApi, OutlineItem } from "../../shell/editorApi";
import { BlockCache, LiveStatic, blockOfAnchor, sameHighlights } from "./LiveStatic";
import { releaseAllLiveDocs } from "../../data/liveDoc";

function block(name: string, id: string, text: string, attrs: Record<string, string | number> = {}): Y.XmlElement {
  const el = new Y.XmlElement(name);
  el.setAttribute("blockId", id);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v as string);
  el.insert(0, [new Y.XmlText(text)]);
  return el;
}

function docOf(...els: (() => Y.XmlElement)[]) {
  const d = new Y.Doc();
  d.getXmlFragment("default").insert(0, els.map((f) => f()));
  return d;
}

const frame = () => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
const textIn = (d: Y.Doc, i: number) => (d.getXmlFragment("default").get(i) as Y.XmlElement).get(0) as Y.XmlText;

afterEach(() => {
  cleanup();
  // No release-grace timer of a page's live doc outlives the file (it would fire after the test DOM is gone).
  releaseAllLiveDocs();
});

describe("BlockCache", () => {
  it("keeps every untouched block's JSON object across edits, and converts like the schema does", () => {
    const d = docOf(() => block("heading", "h1aaaaaa", "Title", { level: 1 }), () => block("paragraph", "p1aaaaaa", "One"), () => block("paragraph", "p2aaaaaa", "Two"));
    const frag = d.getXmlFragment("default");
    const c = new BlockCache();
    const seen: Y.YEvent<Y.AbstractType<unknown>>[][] = [];
    frag.observeDeep((e) => seen.push(e));
    const a = c.doc(frag);
    expect(a).toEqual(yFragmentToJSON(frag));
    textIn(d, 1).insert(3, "!");
    for (const e of seen.flat()) c.dirty(frag, e.target);
    const b = c.doc(frag);
    expect(b).toEqual(yFragmentToJSON(frag));
    const [ah, a1, a2] = a.content as object[];
    const [bh, b1, b2] = b.content as object[];
    expect(bh).toBe(ah);
    expect(b2).toBe(a2);
    expect(b1).not.toBe(a1);
    seen.length = 0;
    frag.insert(0, [block("paragraph", "p0aaaaaa", "Zero")]);
    for (const e of seen.flat()) c.dirty(frag, e.target);
    const n = c.doc(frag).content as object[];
    expect(n.slice(1)).toEqual(b.content);
    expect(n[1]).toBe(bh);
    expect(n[3]).toBe(b2);
  });

  it("finds the block an inline thread starts in", () => {
    const d = docOf(() => block("paragraph", "p1aaaaaa", "first"), () => block("paragraph", "p2aaaaaa", "the boiler valve"));
    const start = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(textIn(d, 1), 4));
    expect(blockOfAnchor(d, start)).toBe("p2aaaaaa");
    expect(blockOfAnchor(d, { nonsense: true })).toBeNull();
  });
});

describe("LiveStatic", () => {
  it("draws the live doc, follows remote edits, reports the outline and a minimal api", async () => {
    const d = docOf(() => block("heading", "h1aaaaaa", "Policy", { level: 2 }), () => block("paragraph", "p1aaaaaa", "Old words"));
    const outline: OutlineItem[][] = [];
    let api: DocEditorApi | null = null;
    render(
      <LiveStatic
        Static={DocStatic}
        ydoc={d}
        synced
        visible
        initial={null}
        base={{ width: "narrow" }}
        onReady={(a) => (api = a)}
        onOutline={(o) => outline.push(o)}
      />,
    );
    expect(screen.getByText("Old words")).toBeTruthy();
    expect(outline.at(-1)).toEqual([{ id: "h1aaaaaa", level: 2, text: "Policy" }]);
    const para = screen.getByText("Old words").closest("[data-block-id]")!;
    act(() => textIn(d, 1).insert(0, "New and "));
    await frame();
    expect(screen.getByText("New and Old words")).toBeTruthy();
    expect(screen.getByText("Policy").closest("[data-block-id]")).toBeTruthy();
    expect(screen.getByText("New and Old words").closest("[data-block-id]")).toBe(para);
    Element.prototype.scrollIntoView = vi.fn();
    expect(api!.scrollToBlock("p1aaaaaa", { flash: true })).toBe(true);
    expect(api!.scrollToBlock("nope0000")).toBe(false);
    expect(api!.addInlineCommentAnchor()).toBeNull();
    expect(api!.wordCount().words).toBe(5);
  });

  it("a remote edit above leaves every other block's DOM node in place (keyed DocStatic + reused JSON)", async () => {
    const d = docOf(...Array.from({ length: 40 }, (_, i) => () => block("paragraph", `p${String(i).padStart(7, "0")}`, `Block ${i}`)));
    render(<LiveStatic Static={DocStatic} ydoc={d} synced visible initial={null} base={{ width: "narrow" }} />);
    const before = [...document.querySelectorAll(".os-doc-body > [data-block-id]")];
    expect(before).toHaveLength(40);
    act(() => d.getXmlFragment("default").insert(0, [block("paragraph", "pnew0000", "Inserted")]));
    await frame();
    act(() => textIn(d, 6).insert(0, "edited "));
    await frame();
    const after = [...document.querySelectorAll(".os-doc-body > [data-block-id]")];
    expect(after).toHaveLength(41);
    expect(after[0]!.textContent).toBe("Inserted");
    const kept = before.filter((_, i) => i !== 5);
    expect(kept.every((el) => el.isConnected)).toBe(true);
    expect(after.slice(1).filter((_, i) => i !== 5)).toEqual(kept);
  });

  it("draws inline comment highlights for a viewer, keeps them on remote edits, and a click opens the thread", async () => {
    const d = docOf(() => block("paragraph", "p1aaaaaa", "intro"), () => block("paragraph", "p2aaaaaa", "check the boiler valve today"));
    const t = textIn(d, 1);
    const anchor = { start: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, 10)), end: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, 22)) };
    const threads = [{ id: "th1", anchor, resolved: false }];
    const clicked = vi.fn();
    Element.prototype.scrollIntoView = vi.fn();
    const props = { Static: DocStatic, ydoc: d, synced: true, visible: true, initial: null, base: { width: "narrow" as const }, comments: threads, onHighlightClick: clicked };
    const { rerender } = render(<LiveStatic {...props} />);
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept beside its one use, as in the Folio source
    const mark = () => document.querySelector('.os-comment[data-thread="th1"]');
    expect(mark()?.textContent).toBe("boiler valve");
    act(() => t.insert(0, "Please "));
    await frame();
    expect(mark()?.textContent).toBe("boiler valve");
    fireEvent.click(mark()!);
    expect(clicked).toHaveBeenCalledWith("th1");
    rerender(<LiveStatic {...props} activeThread="th1" />);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it("an unchanged highlight list keeps its identity; a changed one reuses its equal entries", () => {
    const a = { blockId: "b1", from: 1, to: 4, threadId: "t1" };
    const b = { blockId: "b2", from: 0, to: 2, threadId: "t2" };
    const prev = [a, b];
    expect(sameHighlights(prev, [{ ...a }, { ...b }])).toBe(prev);
    const moved = sameHighlights(prev, [{ ...a }, { ...b, to: 3 }])!;
    expect(moved).not.toBe(prev);
    expect(moved[0]).toBe(a);
    expect(sameHighlights(undefined, [])).toBeUndefined();
  });

  it("while hidden it does not redraw; shown again it catches up", async () => {
    const d = docOf(() => block("paragraph", "p1aaaaaa", "Before"));
    const props = { Static: DocStatic, ydoc: d, synced: true, initial: null, base: { width: "narrow" as const } };
    const { rerender } = render(<LiveStatic {...props} visible={false} />);
    act(() => textIn(d, 0).insert(6, " after"));
    await frame();
    expect(screen.queryByText("Before after")).toBeNull();
    rerender(<LiveStatic {...props} visible />);
    await frame();
    expect(screen.getByText("Before after")).toBeTruthy();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
