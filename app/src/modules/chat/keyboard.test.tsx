// @vitest-environment happy-dom
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { render, settle, unmount } from "../../ui/form/testing";
import { keyboardOverlap, useKeyboardInset } from "./keyboard";

const view = (height: number, offsetTop = 0, scale = 1) => ({ height, offsetTop, scale });

describe("keyboard overlap", () => {
  it("is the part of the chat below the visible viewport while someone types", () => {
    expect(keyboardOverlap(800, view(500), true)).toBe(300);
    expect(keyboardOverlap(800, view(500, 120), true)).toBe(180);
  });

  it("is 0 when nothing is typed, when the page ends above the keyboard, or when the page is zoomed", () => {
    expect(keyboardOverlap(800, view(500), false)).toBe(0);
    expect(keyboardOverlap(480, view(500), true)).toBe(0);
    expect(keyboardOverlap(800, view(250, 0, 2), true)).toBe(0);
  });
});

/** A stand-in for window.visualViewport whose size the test sets. */
class FakeViewport extends EventTarget {
  height = 844;
  offsetTop = 0;
  scale = 1;
  resize(height: number) {
    this.height = height;
    this.dispatchEvent(new Event("resize"));
  }
}

function Chat() {
  const ref = useRef<HTMLDivElement>(null);
  useKeyboardInset(ref, true);
  return (
    <div ref={ref} className="chat">
      <textarea aria-label="Message" />
    </div>
  );
}

afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("useKeyboardInset", () => {
  it("lifts the chat by the keyboard's height while its composer has focus, and drops it once the keyboard goes", async () => {
    const viewport = new FakeViewport();
    vi.stubGlobal("visualViewport", viewport);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 390, 700));
    await render(<Chat />);
    const chat = document.querySelector(".chat") as HTMLElement;
    const box = document.querySelector("textarea") as HTMLTextAreaElement;

    box.focus();
    viewport.resize(500);
    await settle(40);
    expect(chat.style.getPropertyValue("--chat-kb")).toBe("300px");

    viewport.resize(844);
    await settle(40);
    expect(chat.style.getPropertyValue("--chat-kb")).toBe("0px");

    viewport.resize(500);
    box.blur();
    await settle(40);
    expect(chat.style.getPropertyValue("--chat-kb")).toBe("0px");
  });
});
