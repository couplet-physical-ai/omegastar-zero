// @vitest-environment happy-dom
// With the keyboard up, the focused field (or the editor's caret) is scrolled into the part above the keyboard
// and clear of a sheet's sticky footer.
import { afterEach, describe, expect, it } from "vitest";

import { revealFocus, shiftInto } from "./viewport";

type Box = { top: number; bottom: number };
const rect = ({ top, bottom }: Box) => ({ top, bottom, left: 0, right: 390, width: 390, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

/** A sheet that scrolls (top 100, bottom 500) with a sticky footer (420-500) and a field at `field`, moved by scrollTop. */
function sheet(field: Box, view: { height: number; offsetTop: number }) {
  const scroller = document.createElement("div");
  scroller.style.overflowY = "auto";
  scroller.style.scrollPaddingTop = "0px";
  Object.defineProperty(scroller, "scrollHeight", { value: 2000 });
  Object.defineProperty(scroller, "clientHeight", { value: 400 });
  scroller.getBoundingClientRect = () => rect({ top: 100, bottom: 500 });
  const input = document.createElement("input");
  input.getBoundingClientRect = () => rect({ top: field.top - scroller.scrollTop, bottom: field.bottom - scroller.scrollTop });
  const foot = document.createElement("div");
  foot.style.position = "sticky";
  foot.style.bottom = "0px";
  foot.getBoundingClientRect = () => rect({ top: 420, bottom: 500 });
  scroller.append(input, foot);
  document.body.append(scroller);
  input.focus();
  Object.defineProperty(window, "visualViewport", { configurable: true, value: { ...view, scale: 1 } });
  return { scroller, input };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("revealFocus", () => {
  it("moves a field under the sheet's footer to just above it", () => {
    const { scroller } = sheet({ top: 430, bottom: 474 }, { height: 520, offsetTop: 0 });
    expect(revealFocus(window)).toBe(474 - (420 - 8));
    expect(scroller.scrollTop).toBe(62);
  });

  it("moves a field under the keyboard to 24 px above it", () => {
    sheet({ top: 300, bottom: 344 }, { height: 300, offsetTop: 0 });
    expect(revealFocus(window)).toBe(344 - (300 - 24));
  });

  it("leaves a field in view, and does nothing without a focused field", () => {
    const { scroller, input } = sheet({ top: 200, bottom: 244 }, { height: 520, offsetTop: 0 });
    expect(revealFocus(window)).toBe(0);
    input.blur();
    expect(revealFocus(window)).toBe(0);
    expect(scroller.scrollTop).toBe(0);
  });
});

/** A page that scrolls (top 0, bottom 800) holding a comment form: a text box at `field`, its Comment button at `send`. */
function composer(field: Box, send: Box, view: { height: number; offsetTop: number }) {
  const scroller = document.createElement("div");
  scroller.style.overflowY = "auto";
  Object.defineProperty(scroller, "scrollHeight", { value: 2000 });
  Object.defineProperty(scroller, "clientHeight", { value: 800 });
  scroller.getBoundingClientRect = () => rect({ top: 0, bottom: 800 });
  const form = document.createElement("form");
  const text = document.createElement("textarea");
  text.getBoundingClientRect = () => rect({ top: field.top - scroller.scrollTop, bottom: field.bottom - scroller.scrollTop });
  const button = document.createElement("button");
  button.type = "submit";
  button.getBoundingClientRect = () => rect({ top: send.top - scroller.scrollTop, bottom: send.bottom - scroller.scrollTop });
  form.append(text, button);
  scroller.append(form);
  document.body.append(scroller);
  text.focus();
  Object.defineProperty(window, "visualViewport", { configurable: true, value: { ...view, scale: 1 } });
  return scroller;
}

describe("revealFocus with a send button below the field", () => {
  it("brings the Comment button above the keyboard with the comment box", () => {
    const scroller = composer({ top: 300, bottom: 360 }, { top: 372, bottom: 416 }, { height: 400, offsetTop: 0 });
    expect(revealFocus(window)).toBe(416 - (400 - 24));
    expect(scroller.scrollTop).toBe(40);
  });

  it("keeps the box's top in view when the box and the button do not both fit, and ignores a far button", () => {
    const tall = composer({ top: 300, bottom: 700 }, { top: 712, bottom: 756 }, { height: 400, offsetTop: 0 });
    expect(revealFocus(window)).toBe(300 - 8);
    expect(tall.scrollTop).toBe(292);
    document.body.replaceChildren();
    const far = composer({ top: 300, bottom: 344 }, { top: 700, bottom: 744 }, { height: 400, offsetTop: 0 });
    expect(revealFocus(window)).toBe(0);
    expect(far.scrollTop).toBe(0);
  });
});

describe("shiftInto", () => {
  it("keeps the top of something taller than the room in view", () => {
    expect(shiftInto({ top: 100, bottom: 900 }, { top: 50, bottom: 400 })).toBe(50);
    expect(shiftInto({ top: 10, bottom: 30 }, { top: 50, bottom: 400 })).toBe(-40);
    expect(shiftInto({ top: 10, bottom: 900 }, { top: 50, bottom: 400 })).toBe(0);
  });
});
