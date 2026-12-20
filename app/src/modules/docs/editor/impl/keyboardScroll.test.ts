// @vitest-environment jsdom
// With a phone's keyboard up, typing scrolls the page so the caret sits above the keyboard.
// Without a keyboard, ProseMirror keeps the job.
import "../testing/setup";
import { describe, expect, it } from "vitest";
import type { EditorView } from "@tiptap/pm/view";
import { scrollAboveKeyboard } from "./keyboardScroll";

function setup(caret: { top: number; bottom: number }) {
  const scroller = document.createElement("div");
  scroller.style.overflowY = "auto";
  scroller.style.scrollPaddingTop = "104px";
  scroller.getBoundingClientRect = () => new DOMRect(0, 52, 390, 736);
  const dom = document.createElement("div");
  scroller.append(dom);
  document.body.append(scroller);
  const view = { dom, state: { selection: { head: 5 } }, coordsAtPos: () => ({ left: 20, right: 21, ...caret }) } as unknown as EditorView;
  return { scroller, view };
}

const win = (height: number | null, open = true) => ({
  innerHeight: 844,
  innerWidth: 390,
  visualViewport: height === null ? null : { height, offsetTop: 0, scale: 1 },
  document: { documentElement: { dataset: open ? { keyboard: "open" } : {} } },
});

describe("scrollAboveKeyboard", () => {
  it("moves a caret under the keyboard to just above it", () => {
    const { scroller, view } = setup({ top: 700, bottom: 720 });
    expect(scrollAboveKeyboard(view, win(544))).toBe(true);
    // The band ends 24px over the keyboard's top edge (544).
    expect(scroller.scrollTop).toBe(720 - (544 - 24));
  });

  it("leaves a caret that is already in view where it is", () => {
    const { scroller, view } = setup({ top: 300, bottom: 320 });
    expect(scrollAboveKeyboard(view, win(544))).toBe(true);
    expect(scroller.scrollTop).toBe(0);
  });

  it("does nothing without a keyboard: ProseMirror scrolls as it always does", () => {
    const { scroller, view } = setup({ top: 700, bottom: 720 });
    expect(scrollAboveKeyboard(view, win(544, false))).toBe(false);
    expect(scrollAboveKeyboard(view, win(null))).toBe(false);
    expect(scroller.scrollTop).toBe(0);
  });
});
