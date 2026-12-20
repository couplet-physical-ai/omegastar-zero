// The caret stays above an on-screen keyboard.
// ProseMirror scrolls the selection into view by the page scroller's box.
// On a tablet that box runs on under the keyboard, so typing near the bottom would hide the caret.
// While a keyboard is up, this scrolls the page instead, with room to spare above the keys.
// The caret then sits below the sticky bars (scroll-padding-top) and above the keyboard.
// Without a keyboard, ProseMirror scrolls as it always does.
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { shiftInto, visibleRect, type KeyboardWindow } from "../../host/keyboard";

/** Room left between the caret and the keyboard. */
const ABOVE_KEYBOARD = 24;

function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === "auto" || o === "scroll") return p;
  }
  return null;
}

/** handleScrollToSelection: true when it scrolled (or nothing needed to move) with a keyboard up. */
export function scrollAboveKeyboard(view: EditorView, win: KeyboardWindow = window): boolean {
  const seen = visibleRect(win);
  if (!seen) return false;
  const box = scrollerOf(view.dom);
  if (!box) return false;
  let caret: { top: number; bottom: number };
  try {
    caret = view.coordsAtPos(view.state.selection.head);
  } catch {
    return false;
  }
  const r = box.getBoundingClientRect();
  const pad = parseFloat(getComputedStyle(box).scrollPaddingTop) || 0;
  const band = { top: Math.max(r.top + pad, seen.y), bottom: Math.min(r.bottom, seen.y + seen.height) - ABOVE_KEYBOARD };
  const d = shiftInto(caret, band);
  if (d !== 0) box.scrollTop += d;
  return true;
}

export const KeyboardScroll = Extension.create({
  name: "osKeyboardScroll",
  addProseMirrorPlugins() {
    return [new Plugin({ key: new PluginKey("osKeyboardScroll"), props: { handleScrollToSelection: (view) => scrollAboveKeyboard(view) } })];
  },
});
