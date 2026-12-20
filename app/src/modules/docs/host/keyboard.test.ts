// An on-screen keyboard: how much it covers and what stays in view, only while the shell says one is up.
// Also the scroll that puts the caret back between the bars and the keyboard.
import { describe, expect, it } from "vitest";
import { keyboardInset, shiftInto, visibleRect, type KeyboardWindow } from "./keyboard";

function win(innerHeight: number, vv: { height: number; offsetTop?: number; scale?: number } | null, open = true): KeyboardWindow {
  const viewport = vv && { height: vv.height, offsetTop: vv.offsetTop ?? 0, scale: vv.scale ?? 1 };
  return { innerHeight, innerWidth: 390, visualViewport: viewport, document: { documentElement: { dataset: open ? { keyboard: "open" } : {} } } };
}

describe("keyboardInset", () => {
  it("is the part of the layout viewport under the visible one", () => {
    expect(keyboardInset(win(844, { height: 508 }))).toBe(336);
    // iOS scrolls the visible part up to reach a field: the keyboard is what is left below it.
    expect(keyboardInset(win(844, { height: 508, offsetTop: 100 }))).toBe(236);
  });

  it("is 0 when the shell sees no keyboard, while zoomed, and without visualViewport", () => {
    expect(keyboardInset(win(844, { height: 508 }, false))).toBe(0);
    expect(keyboardInset(win(844, { height: 300, scale: 2 }))).toBe(0);
    expect(keyboardInset(win(844, null))).toBe(0);
  });
});

describe("visibleRect", () => {
  it("is the visible part while a keyboard is up, else null", () => {
    expect(visibleRect(win(844, { height: 508, offsetTop: 100 }))).toEqual({ x: 0, y: 100, width: 390, height: 508 });
    expect(visibleRect(win(844, { height: 508 }, false))).toBeNull();
    expect(visibleRect(win(844, { height: 300, scale: 2 }))).toBeNull();
  });

  it("is still the visible part when iOS scrolled it all the way down to the field", () => {
    expect(keyboardInset(win(844, { height: 508, offsetTop: 336 }))).toBe(0);
    expect(visibleRect(win(844, { height: 508, offsetTop: 336 }))).toEqual({ x: 0, y: 336, width: 390, height: 508 });
  });
});

describe("shiftInto", () => {
  const band = { top: 100, bottom: 500 };
  it("scrolls a caret below the band up to its bottom edge, one above it down to its top", () => {
    expect(shiftInto({ top: 600, bottom: 620 }, band)).toBe(120);
    expect(shiftInto({ top: 60, bottom: 80 }, band)).toBe(-40);
    expect(shiftInto({ top: 200, bottom: 220 }, band)).toBe(0);
  });

  it("never pushes the caret's top above the band when the caret is taller than the band", () => {
    expect(shiftInto({ top: 450, bottom: 1000 }, band)).toBe(350);
  });
});
