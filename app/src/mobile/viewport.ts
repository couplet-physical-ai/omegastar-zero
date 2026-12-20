// The part of the page the person can see, for phones with an on-screen keyboard. The keyboard covers the bottom
// of the page without resizing it (iOS, and Chrome by default). The system scrolls the page to keep the field
// in view, which pushes the top bar under the status bar.
//
// On <html> this keeps:
//   --vv-height  the visible height, so the phone shell and lists that open above the keyboard fit into it.
//   --vv-top     how far the system scrolled, so the phone shell stays in the visible part (styles.css).
//   data-keyboard="open" while the keyboard takes a real part of the screen, so the tab bar steps aside.
//
// A pinch-zoomed page keeps its normal layout: zooming also shrinks the visual viewport but opens no keyboard.
//
// The shell then shrinks to the visible part. So the system's own scroll to the focused field moves the shell along
// with it. The field (or the caret of an editor) can then end up below the shrunken page, a sheet's footer
// or the keyboard. When the keyboard opens, changes height or another field takes the focus, `revealFocus` scrolls
// the field's scroll container. The field then sits between the container's sticky bars (its scroll-padding)
// and the keyboard.

/** How much shorter than the tallest seen the visible part must be before it counts as a keyboard, in CSS pixels. */
export const KEYBOARD_MIN = 120;
/** Room left between the field or caret and the keyboard, in CSS pixels. */
export const ABOVE_KEYBOARD = 24;
/** Room left between the field or caret and a container's edge or sticky bar, in CSS pixels. */
export const INSIDE_EDGE = 8;
/** When to look again after a reveal, in milliseconds: the system's own scroll to the field may land after ours. */
export const SETTLE_MS = [300, 700];

export interface VisibleViewport {
  height: number;
  top: number;
  keyboard: boolean;
}

type View = Pick<Window, "innerHeight" | "innerWidth" | "visualViewport">;
interface Span {
  top: number;
  bottom: number;
}

/** The visible part of `view`, given the tallest visible height seen at this width (the screen without a keyboard). */
export function readViewport(view: View, tallest: number): VisibleViewport {
  const viewport = view.visualViewport;
  if (!viewport || Math.abs(viewport.scale - 1) > 0.01) return { height: Math.round(view.innerHeight), top: 0, keyboard: false };
  const height = Math.round(viewport.height);
  return { height, top: Math.max(0, Math.round(viewport.offsetTop)), keyboard: tallest - height >= KEYBOARD_MIN };
}

/**
 * The element that has the focus, inside open shadow roots too.
 * Drive's office editors are web components: `document.activeElement` is only their host while a cell or text box
 * takes typing.
 */
export function focusedElement(doc: Pick<Document, "activeElement"> | undefined): Element | null {
  let element = doc?.activeElement ?? null;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element;
}

/** Whether `element` takes typing, so an on-screen keyboard may be up for it. */
export const takesTyping = (element: Element | null): boolean =>
  Boolean(element?.matches('input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"]), textarea, [contenteditable]:not([contenteditable="false"])'));

/** How far a scroller must move (positive: down) so `target` sits inside `band`, keeping its top in view first. */
export function shiftInto(target: Span, band: Span): number {
  if (target.bottom > band.bottom) return Math.max(0, Math.min(target.bottom - band.bottom, target.top - band.top));
  if (target.top < band.top) return target.top - band.top;
  return 0;
}

/** Where the caret of the selection inside `editable` is, or null when the selection is elsewhere or has no box. */
function caretRect(view: Window, editable: Element): Span | null {
  const selection = view.getSelection?.();
  const node = selection?.focusNode;
  if (!selection || !node || !editable.contains(node)) return null;
  const range = view.document.createRange();
  range.setStart(node, selection.focusOffset);
  range.collapse(true);
  const rects = range.getClientRects();
  const rect = rects.length > 0 ? rects[rects.length - 1] : range.getBoundingClientRect();
  if (rect && rect.height > 0) return rect;
  // An empty line has no text to measure: take the element at the caret, at most a line of it.
  const element = node.nodeType === 1 ? ((node.childNodes[selection.focusOffset] ?? node) as Element) : node.parentElement;
  if (!element || element === editable || typeof element.getBoundingClientRect !== "function") return null;
  const box = element.getBoundingClientRect();
  const line = parseFloat(view.getComputedStyle(element).lineHeight) || 24;
  return { top: box.top, bottom: Math.min(box.bottom, box.top + line) };
}

/** The nearest ancestor of `element` that scrolls up and down and has more to show, else the page's own scroller. */
function scrollerOf(view: Window, element: Element): Element | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent.scrollHeight <= parent.clientHeight) continue;
    if (/^(auto|scroll|overlay)$/.test(view.getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

/** How far below a field its form's send button may sit and still be brought into view with it, in pixels. */
const SEND_REACH = 160;

/**
 * A text field's box, stretched down to its form's send button when that sits just below it (a comment box
 * and its Comment button). While the person types, the button stays above the keyboard. `shiftInto` keeps
 * the field's top first if both do not fit.
 */
function withSend(field: Element): Span {
  const box = field.getBoundingClientRect();
  const form = field.closest("form");
  const send = form?.querySelector('button[type="submit"], button:not([type])');
  if (!send || form?.closest("dialog")) return box;
  const button = send.getBoundingClientRect();
  if (button.height === 0 || button.top < box.top || button.top - box.bottom > SEND_REACH) return box;
  return { top: box.top, bottom: Math.max(box.bottom, button.bottom) };
}

/**
 * Scrolls the focused field (or an editor's caret) of `view` into the visible part above the keyboard, inside each
 * of its scroll containers below their sticky bars (scroll-padding-top and -bottom). Returns the total distance
 * scrolled.
 */
export function revealFocus(view: Window = window): number {
  const active = focusedElement(view.document);
  if (!active || !takesTyping(active)) return 0;
  const target = () => (active.matches('[contenteditable]') && caretRect(view, active)) || withSend(active);
  const viewport = view.visualViewport;
  const seen = { top: viewport ? viewport.offsetTop : 0, bottom: viewport ? viewport.offsetTop + viewport.height : view.innerHeight };
  let moved = 0;
  for (let scroller = scrollerOf(view, active); scroller; scroller = scrollerOf(view, scroller)) {
    const box = scroller.getBoundingClientRect();
    const style = view.getComputedStyle(scroller);
    const band = {
      top: Math.max(box.top + (parseFloat(style.scrollPaddingTop) || 0) + INSIDE_EDGE, seen.top + INSIDE_EDGE),
      bottom: Math.min(box.bottom - (parseFloat(style.scrollPaddingBottom) || 0) - INSIDE_EDGE, seen.bottom - ABOVE_KEYBOARD),
    };
    // A sheet's or dialog's sticky head and footer lie over its fields: keep the field between them.
    for (const child of Array.from(scroller.children)) {
      const childStyle = view.getComputedStyle(child);
      if (childStyle.position !== "sticky" || child.contains(active)) continue;
      const edge = child.getBoundingClientRect();
      if (childStyle.bottom !== "auto") band.bottom = Math.min(band.bottom, edge.top - INSIDE_EDGE);
      else if (childStyle.top !== "auto") band.top = Math.max(band.top, edge.bottom + INSIDE_EDGE);
    }
    const shift = shiftInto(target(), band);
    if (shift === 0) continue;
    const before = scroller.scrollTop;
    scroller.scrollTop = before + shift;
    moved += scroller.scrollTop - before;
  }
  return moved;
}

/** Keeps `--vv-height`, `--vv-top` and `data-keyboard` on `root` up to date; returns the function that stops it. */
export function followVisualViewport(view: Window = window, root: HTMLElement = document.documentElement): () => void {
  // The tallest visible height per width: a rotation or a resized window starts over.
  const tallest = new Map<number, number>();
  let open = false;
  let height = 0;
  let frame = 0;
  let blurTimer: ReturnType<typeof setTimeout> | undefined;
  const later: ReturnType<typeof setTimeout>[] = [];
  const nextFrame = (run: () => void): number => (view.requestAnimationFrame ? view.requestAnimationFrame(run) : Number(setTimeout(run, 16)));
  const cancelFrame = (id: number) => (view.cancelAnimationFrame ? view.cancelAnimationFrame(id) : clearTimeout(id));
  // Runs after the shell has taken its new size, so the field is measured where it now is. It runs again once
  // the system's own scroll to the field is over (iOS scrolls a sheet to a field it thinks is clear, under the sheet's
  // footer).
  const reveal = () => {
    if (!frame) {
      frame = nextFrame(() => {
        frame = 0;
        if (open) revealFocus(view);
      });
    }
    for (const timer of later.splice(0)) clearTimeout(timer);
    for (const wait of SETTLE_MS) later.push(setTimeout(() => open && revealFocus(view), wait));
  };
  const update = () => {
    const width = Math.round(view.innerWidth);
    const seen = Math.max(tallest.get(width) ?? 0, Math.round(view.innerHeight), Math.round(view.visualViewport?.height ?? 0));
    tallest.set(width, seen);
    const now = readViewport(view, seen);
    root.style.setProperty("--vv-height", `${now.height}px`);
    root.style.setProperty("--vv-top", `${now.top}px`);
    // A shorter window on a computer is no keyboard: only count it while a field has the focus.
    const keyboard = now.keyboard && takesTyping(focusedElement(view.document));
    if (keyboard) root.dataset.keyboard = "open";
    else delete root.dataset.keyboard;
    const changed = keyboard && (!open || now.height !== height);
    open = keyboard;
    height = now.height;
    if (changed) reveal();
  };
  // A tap on a button (a sheet's Save) blurs the field before the click. The sheet must not move under the finger
  // between the press and the click, so the check waits until the tap is done. The keyboard closing then moves it.
  const blurred = () => {
    clearTimeout(blurTimer);
    blurTimer = setTimeout(update, 250);
  };
  const focused = () => {
    clearTimeout(blurTimer);
    update();
    if (open) reveal();
  };
  update();
  const viewport = view.visualViewport;
  const target: EventTarget = viewport ?? view;
  target.addEventListener("resize", update);
  viewport?.addEventListener("scroll", update);
  view.addEventListener?.("focusout", blurred);
  view.addEventListener?.("focusin", focused);
  return () => {
    target.removeEventListener("resize", update);
    viewport?.removeEventListener("scroll", update);
    view.removeEventListener?.("focusout", blurred);
    view.removeEventListener?.("focusin", focused);
    clearTimeout(blurTimer);
    for (const timer of later.splice(0)) clearTimeout(timer);
    if (frame) cancelFrame(frame);
  };
}
