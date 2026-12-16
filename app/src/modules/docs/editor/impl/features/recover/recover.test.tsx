// @vitest-environment jsdom
// Two clients, two Y.Docs, updates exchanged by hand: A moves or turns a block into another type while B types in
// it. Every character B typed must end exactly once in its own block (or in B's notice), and both docs agree.
import "../../../testing/setup";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { block, caretBlock, caretEnd, caretIn, flush, group, json, notices, p, pair, rewrite, seeded, send, settle, settleAll, table, textOf, type, type J } from "./testkit";

const docsEqual = (ea: Editor, eb: Editor) => expect(json(eb)).toBe(json(ea));

const P1 = "p1aaaaaaaa";
const P2 = "p2aaaaaaaa";
const P0 = "p0aaaaaaaa";
const two = () => ({ type: "doc", content: [p("first block", P1), p("second block", P2)] });

describe("typing displaced by a concurrent move or Turn into comes back", () => {
  it("move down: B's sentence leaves the other paragraph and returns to its own, caret after it", async () => {
    const { a, b, ea, eb } = pair(two());
    await flush();
    caretIn(ea(), P1, 1);
    act(() => void ea().commands.osMoveBlock("down"));
    caretEnd(eb(), P1);
    type(eb(), " plus B's sentence");
    await settle(a, b);
    expect(textOf(ea(), P1)).toBe("first block plus B's sentence");
    expect(textOf(ea(), P2)).toBe("second block");
    expect(ea().state.doc.firstChild?.attrs.blockId).toBe(P2);
    type(eb(), "!");
    await settle(a, b);
    expect(textOf(ea(), P1)).toBe("first block plus B's sentence!");
    docsEqual(ea(), eb());
  });

  for (const [mover, typist] of [
    [P2, P2],
    [P1, P1],
    [P2, P1],
  ] as const) {
    it(`move up ${mover} while B types in the middle of ${typist}`, async () => {
      const { a, b, ea, eb } = pair({ type: "doc", content: [p("zero line", P0), p("first block", P1), p("second block", P2)] });
      await flush();
      const was = textOf(ea(), typist)!;
      caretIn(ea(), mover, 1);
      act(() => void ea().commands.osMoveBlock("up"));
      caretIn(eb(), typist, 5);
      type(eb(), "XYZ ");
      await settle(a, b);
      expect(textOf(ea(), typist)).toBe(`${was.slice(0, 5)}XYZ ${was.slice(5)}`);
      expect(ea().state.doc.textContent.split("XYZ").length).toBe(2);
      expect(notices(eb())).toEqual([]);
      docsEqual(ea(), eb());
    });
  }

  it("A had seen half of the sentence when it moved the block: nothing doubles", async () => {
    const { a, b, ea, eb } = pair(two());
    await flush();
    caretEnd(eb(), P1);
    type(eb(), " seen");
    send(b, a);
    caretIn(ea(), P1, 1);
    act(() => void ea().commands.osMoveBlock("down"));
    type(eb(), " unseen");
    await settle(a, b);
    expect(textOf(ea(), P1)).toBe("first block seen unseen");
    expect(textOf(ea(), P2)).toBe("second block");
    docsEqual(ea(), eb());
  });

  for (const [name, kind, attrs] of [
    ["heading", "heading", { level: 2 }],
    ["bullet list", "bulletList", undefined],
    ["panel", "panel", undefined],
  ] as const) {
    it(`Turn into ${name}: the insert that died with the old block is typed back in`, async () => {
      const { a, b, ea, eb } = pair(two());
      await flush();
      caretIn(ea(), P1, 1);
      act(() => void ea().commands.osTurnInto(kind, attrs));
      caretEnd(eb(), P1);
      type(eb(), " plus B's sentence");
      await settle(a, b);
      expect(textOf(ea(), P1)).toBe("first block plus B's sentence");
      expect(block(ea(), P1)?.node.type.name).toBe(kind === "heading" ? "heading" : "paragraph");
      expect(caretBlock(eb())).toBe(P1);
      expect(eb().state.selection.$head.parentOffset).toBe("first block plus B's sentence".length);
      docsEqual(ea(), eb());
    });
  }

  it("plain text: a repeated letter, a typo A fixed in B's words, and A typing at the same spot (that one in doubt)", async () => {
    const { a, b, ea, eb, unmount } = pair({ type: "doc", content: [p("helo world", P0), p("first block", P1), p("cat", P2)] });
    await flush();
    caretEnd(eb(), P1);
    type(eb(), " the cat");
    send(b, a);
    caretIn(eb(), P0, 3);
    type(eb(), "l");
    caretIn(ea(), P0, 1);
    act(() => void ea().commands.osTurnInto("heading", { level: 2 }));
    caretIn(ea(), P1, "first block the ca".length);
    type(ea(), "r");
    caretEnd(ea(), P2);
    type(ea(), " sits");
    caretIn(ea(), P2, 1);
    act(() => void ea().commands.osTurnInto("heading", { level: 3 }));
    caretIn(ea(), P1, 1);
    act(() => void ea().commands.osMoveBlock("up"));
    caretEnd(eb(), P1);
    type(eb(), "s");
    caretEnd(eb(), P2);
    type(eb(), "s");
    await settle(a, b);
    // B's "s" and A's " sits" both went after "cat": an "s" A had seen and typed before would look the same.
    expect([textOf(ea(), P0), textOf(ea(), P1), textOf(ea(), P2)]).toEqual(["hello world", "first block the carts", "cat sits"]);
    expect(notices(eb())).toEqual(["s"]);
    docsEqual(ea(), eb());
    unmount();
  });

  it("a table row move while B types in a cell", async () => {
    const ids = ["c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7"].map((c) => `${c}aaaaaaaa`);
    const rows = [["Name", "Qty"], ["banana", "2"], ["apple", "1"], ["cherry", "3"]];
    const { a, b, ea, eb } = pair({ type: "doc", content: [p("intro", P0), table("t1aaaaaaaa", rows, ids), p("", P2)] });
    await flush();
    caretIn(ea(), ids[2]!, 1);
    act(() => void ea().commands.osTableMove("row", 1));
    caretEnd(eb(), ids[2]!);
    type(eb(), " split");
    await settle(a, b);
    expect(textOf(ea(), ids[2]!)).toBe("banana split");
    const all = ids.map((id) => textOf(ea(), id));
    expect(all.filter((t) => t?.includes("split"))).toEqual(["banana split"]);
    docsEqual(ea(), eb());
  });

  it("the block was deleted: the text waits in a notice with Copy and Dismiss", async () => {
    const { a, b, ea, eb } = pair({ type: "doc", content: [p("zero line", P0), p("first block", P1), p("second block", P2)] });
    await flush();
    caretIn(ea(), P1, 1);
    act(() => void ea().commands.osDeleteBlock());
    caretEnd(eb(), P1);
    type(eb(), " lost words");
    await settle(a, b);
    expect(textOf(ea(), P1)).toBeNull();
    expect(ea().state.doc.textContent).not.toContain("lost words");
    expect(notices(eb())).toEqual([" lost words"]);
    await vi.waitFor(() => expect(document.body.querySelector(".os-recover [role=status]")).not.toBeNull());
    await flush();
    const box = document.body.querySelector<HTMLElement>(".os-recover [role=status]");
    expect(box?.getAttribute("aria-live")).toBe("polite");
    expect(box?.textContent).toContain("couldn’t be placed");
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const [copy, dismiss] = Array.from(box!.querySelectorAll("button"));
    expect([box!.getAttribute("aria-keyshortcuts"), copy!.hasAttribute("aria-keyshortcuts")]).toEqual(["Control+Alt+N", false]);
    act(() => void fireEvent.keyDown(eb().view.dom, { key: "n", code: "KeyN", ctrlKey: true, altKey: true }));
    expect(document.activeElement).toBe(copy);
    act(() => void fireEvent.keyDown(copy!, { key: "Escape" }));
    expect(eb().view.hasFocus()).toBe(true);
    await act(async () => void fireEvent.click(copy!));
    expect(writeText).toHaveBeenCalledWith(" lost words");
    act(() => void fireEvent.click(dismiss!));
    expect(document.body.querySelector(".os-recover")).toBeNull();
    expect(notices(eb())).toEqual([]);
  });

  it("markSaved keeps typing from the last few seconds (a move made before the save may still arrive)", async () => {
    const { a, b, ea, eb } = pair(two());
    await flush();
    caretEnd(eb(), P1);
    type(eb(), " fresh");
    expect(eb().commands.osMarkSaved()).toBe(true);
    caretIn(ea(), P1, 1);
    act(() => void ea().commands.osTurnInto("heading", { level: 2 }));
    await settle(a, b);
    expect(textOf(ea(), P1)).toBe("first block fresh");
  });

  it("the typist's own delete is not undone by recovery", async () => {
    const { a, b, ea, eb } = pair(two());
    await flush();
    caretEnd(eb(), P1);
    type(eb(), " oops");
    act(() => void eb().view.dispatch(eb().state.tr.delete(eb().state.selection.from - 5, eb().state.selection.from)));
    caretIn(ea(), P1, 1);
    act(() => void ea().commands.osTurnInto("heading", { level: 3 }));
    await settle(a, b);
    expect(textOf(ea(), P1)).toBe("first block");
    expect(notices(eb())).toEqual([]);
  });
});

const count = (s: string, part: string) => s.split(part).length - 1;

describe("surrogate pairs", () => {
  const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it("pieces next to and holding 😀, 👨‍👩‍👧 and 𠮷 come back whole while A moves the block and types emoji sharing their high halves", async () => {
    const { a, b, ea, eb, unmount } = pair({ type: "doc", content: [p("first 😀 block", P1), p("second block", P2)] });
    await flush();
    caretIn(eb(), P1, "first 😀".length);
    type(eb(), "x𠮷");
    caretEnd(eb(), P1);
    type(eb(), "👨‍👩‍👧😀𠮷y");
    const at = block(ea(), P1)!.pos + 1 + "first ".length;
    act(() => void ea().view.dispatch(ea().state.tr.insertText("😁", at, at + 2)));
    caretEnd(ea(), P1);
    type(ea(), "👦");
    caretIn(ea(), P1, 1);
    act(() => void ea().commands.osMoveBlock("down"));
    await settle(a, b);
    const texts = [ea(), eb()].map((e) => e.state.doc.textContent);
    expect(texts.filter((t) => LONE.test(t) || t.includes("\uFFFD"))).toEqual([]);
    const t = textOf(ea(), P1)!;
    expect(["x𠮷", "👨‍👩‍👧😀𠮷y", "😁", "👦"].map((s) => count(t, s))).toEqual([1, 1, 1, 1]);
    expect(t).toBe("first x𠮷😁 block👨‍👩‍👧😀𠮷y👦");
    expect(notices(eb())).toEqual([]);
    docsEqual(ea(), eb());
    unmount();
  });
});

describe("with caretKeep (the typist's editor has focus)", () => {
  for (const op of ["heading", "down"] as const) {
    it(`${op}: B's caret ends right after its recovered sentence and typing goes on there`, async () => {
      const { a, b, ea, eb } = pair(two());
      await flush();
      act(() => eb().view.focus());
      expect(eb().view.hasFocus()).toBe(true);
      caretEnd(eb(), P1);
      type(eb(), " plus B");
      caretIn(ea(), P1, 1);
      act(() => void (op === "heading" ? ea().commands.osTurnInto("heading", { level: 2 }) : ea().commands.osMoveBlock("down")));
      type(eb(), "'s sentence");
      send(a, b);
      await flush();
      expect(caretBlock(eb())).toBe(P1);
      expect(eb().state.selection.$head.parentOffset).toBe("first block plus B's sentence".length);
      type(eb(), "!");
      await settle(a, b);
      expect(textOf(ea(), P1)).toBe("first block plus B's sentence!");
      docsEqual(ea(), eb());
    });
  }

  it("a caret B moved to another block stays there", async () => {
    const { a, b, ea, eb } = pair(two());
    await flush();
    act(() => eb().view.focus());
    caretEnd(eb(), P1);
    type(eb(), " plus B");
    caretIn(eb(), P2, 3);
    caretIn(ea(), P1, 1);
    act(() => void ea().commands.osTurnInto("heading", { level: 2 }));
    await settle(a, b);
    expect(textOf(ea(), P1)).toBe("first block plus B");
    expect([caretBlock(eb()), eb().state.selection.$head.parentOffset]).toEqual([P2, 3]);
  });
});

const all = (eds: (() => Editor)[], id: string) => eds.map((e) => textOf(e(), id));
const quiet = (eds: (() => Editor)[]) => expect(eds.map((e) => notices(e()))).toEqual(eds.map(() => []));

describe("a whole-page rewrite (same blockIds and text, every Y item new) is not a move: nothing comes back twice", () => {
  it("3 clients: B's Q synced, A rewrites, C types YZ before the Q copy", async () => {
    const { ys, eds, unmount } = group(two(), 3);
    const [ea, eb, ec] = eds;
    await flush();
    caretIn(eb!(), P1, 5);
    type(eb!(), "Q");
    await settleAll(ys);
    rewrite(ys[0]!);
    send(ys[0]!, ys[2]!);
    caretIn(ec!(), P1, 5);
    type(ec!(), "YZ");
    await settleAll(ys);
    expect(all(eds, P1)).toEqual(Array(3).fill("firstYZQ block"));
    expect(json(eb!())).toBe(json(ea!()));
    quiet(eds);
    unmount();
  });

  it("2 clients: B's Q synced, A rewrites and types before the copy", async () => {
    const { ys, eds, unmount } = group(two(), 2);
    await flush();
    caretIn(eds[1]!(), P1, 5);
    type(eds[1]!(), "Q");
    await settleAll(ys);
    rewrite(ys[0]!);
    caretIn(eds[0]!(), P1, 5);
    type(eds[0]!(), "YZ");
    await settleAll(ys);
    expect(all(eds, P1)).toEqual(Array(2).fill("firstYZQ block"));
    quiet(eds);
    unmount();
  });

  it("2 clients: B offline types Q, A rewrites without it and types elsewhere in the block: Q comes back once", async () => {
    const { ys, eds, unmount } = group(two(), 2);
    await flush();
    caretIn(eds[1]!(), P1, 5);
    type(eds[1]!(), "Q");
    rewrite(ys[0]!);
    caretIn(eds[0]!(), P1, 2);
    type(eds[0]!(), "YZ");
    await settleAll(ys);
    expect(all(eds, P1)).toEqual(Array(2).fill("fiYZrstQ block"));
    quiet(eds);
    unmount();
  });

  for (const synced of [true, false])
    it(`2 clients: A types before B's last letter after seeing it, then rewrites (${synced ? "after syncing that" : "at once"})`, async () => {
      const { ys, eds, unmount } = group(two(), 2);
      await flush();
      caretEnd(eds[1]!(), P1);
      type(eds[1]!(), "Q");
      await settleAll(ys);
      caretIn(eds[0]!(), P1, "first block".length);
      type(eds[0]!(), "Z");
      if (synced) await settleAll(ys);
      rewrite(ys[0]!);
      await settleAll(ys);
      expect(all(eds, P1)).toEqual(Array(2).fill("first blockZQ"));
      expect(notices(eds[1]!())).toEqual(synced ? [] : ["Q"]);
      unmount();
    });

  for (const late of [false, true])
    it(`2 clients: B types R right after its Q ${late ? "before" : "after"} the rewrite reaches it`, async () => {
      const { ys, eds, unmount } = group(two(), 2);
      const [ea, eb] = eds;
      await flush();
      caretIn(eb!(), P1, 5);
      type(eb!(), "Q");
      await settleAll(ys);
      rewrite(ys[0]!);
      if (!late) send(ys[0]!, ys[1]!);
      caretIn(eb!(), P1, 6);
      type(eb!(), "R");
      caretIn(ea!(), P1, 5);
      type(ea!(), "YZ");
      await settleAll(ys);
      expect(all(eds, P1)).toEqual(Array(2).fill("firstYZQR block"));
      quiet(eds);
      unmount();
    });
});

const rephrase = (id: string, text: string) => (doc: J) => ({
  ...doc,
  content: (doc.content as J[]).map((n) => ((n.attrs as J | undefined)?.blockId === id ? { ...n, content: [{ type: "text", text }] } : n)),
});

describe("what a person sees: the page plus the notice give back what they typed", () => {
  it("an agent rephrases the paragraph while B finishes a sentence: one notice, in order, naming the block, until dismissed", async () => {
    const { a, b, ea, eb, unmount } = pair({ type: "doc", content: [p("Storage is full.", P1), p("Second block", P2)] });
    await flush();
    const typed = " The grid stays up today.";
    caretEnd(eb(), P1);
    type(eb(), " The grid stays up");
    send(b, a);
    rewrite(a, rephrase(P1, "Storage is full; grid stays up."));
    type(eb(), " today.");
    await settle(a, b);
    expect([textOf(ea(), P1), textOf(eb(), P1)]).toEqual(Array(2).fill("Storage is full; grid stays up."));
    expect(notices(eb())).toEqual([typed]);
    const box = await vi.waitFor(() => document.body.querySelector<HTMLElement>(".os-recover [role=status]")!);
    const shown = () => [box.querySelector(".os-recover-where")?.textContent, box.querySelector(".os-recover-text")?.textContent];
    expect(shown()).toEqual(["In \u201cStorage is full; grid stays up.\u201d", typed]);
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await act(async () => void fireEvent.click(box.querySelector("button")!));
    expect(writeText).toHaveBeenCalledWith(typed);
    caretEnd(eb(), P2);
    type(eb(), " and more");
    caretIn(ea(), P2, 0);
    type(ea(), "A: ");
    await settle(a, b);
    vi.useFakeTimers();
    act(() => void vi.advanceTimersByTime(60_000));
    vi.useRealTimers();
    await flush();
    expect([notices(eb()), document.body.contains(box), shown()[1]]).toEqual([[typed], true, typed]);
    act(() => void fireEvent.click(box.querySelectorAll("button")[1]!));
    expect([notices(eb()), document.body.querySelector(".os-recover")]).toEqual([[], null]);
    unmount();
  });
});

describe("normal collaboration", () => {
  it("typing in other blocks or in the same block writes nothing but the typing", async () => {
    const { a, b, own, ea, eb } = pair({ type: "doc", content: [p("zero line", P0), p("first block", P1), p("second block", P2)] });
    await flush();
    const before = own.a + own.b;
    const rnd = seeded(7);
    let keys = 0;
    for (let i = 0; i < 40; i += 1) {
      const ed = rnd() < 0.5 ? ea() : eb();
      const id = [P0, P1, P2][Math.floor(rnd() * 3)];
      caretIn(ed, id!, Math.floor(rnd() * (block(ed, id!)!.node.content.size + 1)));
      const s = "ab".slice(0, 1 + Math.floor(rnd() * 2));
      type(ed, s);
      keys += s.length;
      if (rnd() < 0.4) await settle(a, b);
    }
    await settle(a, b);
    expect(own.a + own.b - before).toBe(keys);
    docsEqual(ea(), eb());
  });
});

// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
