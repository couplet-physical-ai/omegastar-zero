import { type RefObject, useEffect } from "react";

/** What the browser's visual viewport (`window.visualViewport`) reports. */
export interface VisualViewportBox {
  offsetTop: number;
  height: number;
  scale: number;
}

/**
 * How many CSS px of a box's bottom the on-screen keyboard covers: the part below the visual viewport.
 * Only while someone types into the box, and never while the page is zoomed in (that shrinks the visual viewport too).
 */
export function keyboardOverlap(bottom: number, viewport: VisualViewportBox, typing: boolean): number {
  if (!typing || Math.abs(viewport.scale - 1) > 0.01) return 0;
  return Math.max(0, Math.round(bottom - (viewport.offsetTop + viewport.height)));
}

const EDITABLE = "input, textarea, select, [contenteditable='true']";

/**
 * Keeps the CSS variable `--chat-kb` on the element at the keyboard's overlap.
 * The chat then lifts its composer above an on-screen keyboard the layout does not make room for.
 * iOS keeps the layout viewport when the keyboard opens. The overlap is measured, so it is 0 wherever the page already ends above the keyboard.
 * `mounted`: the element is on the page (the chat shows a starting screen first).
 */
export function useKeyboardInset(ref: RefObject<HTMLElement | null>, mounted: boolean): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    const el = ref.current;
    if (!mounted || !viewport || !el) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const active = document.activeElement;
        const typing = active instanceof HTMLElement && el.contains(active) && active.matches(EDITABLE);
        const px = keyboardOverlap(el.getBoundingClientRect().bottom, viewport, typing);
        el.style.setProperty("--chat-kb", `${px}px`);
      });
    };
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    el.addEventListener("focusin", update);
    el.addEventListener("focusout", update);
    update();
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      el.removeEventListener("focusin", update);
      el.removeEventListener("focusout", update);
      el.style.removeProperty("--chat-kb");
    };
  }, [ref, mounted]);
}
