// Small subscriptions to editor state for the overlays (snapshots are stable values, so React skips no-op renders).
import { useCallback, useSyncExternalStore } from "react";
import type { Editor } from "@tiptap/core";

export function useEditorValue<T>(editor: Editor, read: (e: Editor) => T): T {
  const subscribe = useCallback(
    (fn: () => void) => {
      editor.on("transaction", fn);
      editor.on("update", fn);
      return () => {
        editor.off("transaction", fn);
        editor.off("update", fn);
      };
    },
    [editor],
  );
  return useSyncExternalStore(subscribe, () => read(editor));
}

/** The editor's DOM, or null while it is not mounted (or already destroyed). */
export function viewDom(editor: Editor): HTMLElement | null {
  if (editor.isDestroyed) return null;
  try {
    return editor.view.dom;
  } catch {
    return null;
  }
}

/** Runs an editor call that may race a destroyed editor during unmount. */
export function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // The editor went away first; nothing left to clean up.
  }
}

/** The nearest scrolling ancestor of `el` (null = the window scrolls). */
export function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll" || o === "overlay") && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

/** The bottom of a sticky toolbar row pinned at `top` above the page, if there is one. */
function stickyBottom(host: HTMLElement, top: number): number {
  const bar = host.closest(".os-doc-host")?.querySelector<HTMLElement>(":scope > .os-toolbar-slot");
  const b = bar?.getBoundingClientRect();
  return b && b.height > 0 && b.bottom > top && b.top <= top + 1 ? b.bottom : top;
}

/** The visible band of the page around `host`: below sticky toolbars, inside the scroller. */
export function visibleBand(host: HTMLElement): { top: number; bottom: number; right: number } {
  const sc = scrollParent(host)?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight);
  return { top: stickyBottom(host, Math.max(sc.top, 0)), bottom: Math.min(sc.bottom, window.innerHeight), right: Math.min(sc.right, window.innerWidth) };
}

/** Focuses an element inside a popover once it is placed (popovers render hidden until positioned). Returns a cancel. */
export function focusWhenVisible(get: () => HTMLElement | null | undefined, after?: (el: HTMLElement) => void): () => void {
  let tries = 0;
  let frame = 0;
  const attempt = () => {
    const el = get();
    if (el && getComputedStyle(el).visibility === "visible") {
      el.focus({ preventScroll: true });
      after?.(el);
    } else if ((tries += 1) < 30) frame = requestAnimationFrame(attempt);
  };
  frame = requestAnimationFrame(attempt);
  return () => cancelAnimationFrame(frame);
}
