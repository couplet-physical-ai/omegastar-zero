// A phone's or tablet's on-screen keyboard, for the editor's caret and popovers.
// The app shell tracks it (mobile/viewport.ts): data-keyboard="open" on <html> while one is up.
// visualViewport gives the numbers: the keyboard covers the layout viewport below the visible part.

type Viewport = Pick<VisualViewport, "height" | "offsetTop" | "scale">;
export interface KeyboardWindow {
  innerHeight: number;
  innerWidth: number;
  visualViewport: Viewport | null;
  document: { documentElement: { dataset: DOMStringMap } };
}

const keyboardUp = (win: KeyboardWindow): boolean => win.document.documentElement.dataset["keyboard"] === "open";

/** Pixels at the bottom of the layout viewport an on-screen keyboard covers; 0 without one or while zoomed. */
export function keyboardInset(win: KeyboardWindow = window): number {
  const vv = win.visualViewport;
  if (!vv || !keyboardUp(win) || Math.abs(vv.scale - 1) > 0.01) return 0;
  return Math.max(0, Math.round(win.innerHeight - vv.height - vv.offsetTop));
}

/**
 * The part of the layout viewport the person sees while a keyboard is up, else null. iOS may scroll the visible part
 * all the way down to reach a field, so the keyboard then covers nothing of the layout viewport. The shell's
 * data-keyboard says whether one is up, not keyboardInset.
 */
export function visibleRect(win: KeyboardWindow = window): { x: number; y: number; width: number; height: number } | null {
  const vv = win.visualViewport;
  if (!vv || !keyboardUp(win) || Math.abs(vv.scale - 1) > 0.01) return null;
  return { x: 0, y: Math.max(0, vv.offsetTop), width: win.innerWidth, height: vv.height };
}

/** How far a scroller must move (positive: down) so `caret` sits inside `band`; 0 when it already does. */
export function shiftInto(caret: { top: number; bottom: number }, band: { top: number; bottom: number }): number {
  if (caret.bottom > band.bottom) return Math.min(caret.bottom - band.bottom, caret.top - band.top);
  if (caret.top < band.top) return caret.top - band.top;
  return 0;
}
