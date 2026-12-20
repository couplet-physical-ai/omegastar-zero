// Keeps the call's frame over the Meetings page's stage. The frame sits in a fixed box of its own, because an iframe
// that moves to another parent reloads, and Jitsi would drop the call.

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * The CSS clip-path that shows only the part of `stage` inside `seen`, the area its scrolling parents leave in view.
 * The frame keeps the stage's full size, so Jitsi lays out the call once and scrolling only uncovers it.
 */
export function clipFor(stage: Box, seen: Box): string {
  const left = Math.max(seen.left, stage.left);
  const top = Math.max(seen.top, stage.top);
  const right = Math.min(seen.right, stage.right);
  const bottom = Math.min(seen.bottom, stage.bottom);
  if (right <= left || bottom <= top) return "inset(50%)";
  return `inset(${top - stage.top}px ${stage.right - right}px ${stage.bottom - bottom}px ${left - stage.left}px)`;
}

/** The part of the window that `element`'s clipping parents leave in view. */
function inView(element: HTMLElement): Box {
  let seen: Box = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const rect = node.getBoundingClientRect();
    const left = rect.left + node.clientLeft;
    const top = rect.top + node.clientTop;
    seen = {
      left: Math.max(seen.left, left),
      top: Math.max(seen.top, top),
      right: Math.min(seen.right, left + node.clientWidth),
      bottom: Math.min(seen.bottom, top + node.clientHeight),
    };
  }
  return seen;
}

function place(frame: HTMLElement, stage: HTMLElement): void {
  const rect = stage.getBoundingClientRect();
  const seen = inView(stage);
  frame.style.left = `${rect.left}px`;
  frame.style.top = `${rect.top}px`;
  frame.style.width = `${rect.width}px`;
  frame.style.height = `${rect.height}px`;
  frame.style.clipPath = clipFor(rect, seen);
}

/** Events after which the stage may sit elsewhere on screen without changing size. */
const MOVES = ["scroll", "touchmove", "touchend", "transitionend", "animationend"] as const;

/**
 * Lays `frame` over `stage` now and after every resize, scroll or layout change around it, at most once a frame.
 * The returned function stops that and sends the frame back off screen; it keeps its size there.
 */
export function coverStage(frame: HTMLElement, stage: HTMLElement): () => void {
  let pending = 0;
  const later = () => {
    if (pending) return;
    pending = requestAnimationFrame(() => {
      pending = 0;
      place(frame, stage);
    });
  };
  place(frame, stage);
  const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later);
  for (let node: HTMLElement | null = stage; node; node = node.parentElement) sizes?.observe(node);
  const options = { capture: true, passive: true } as const;
  for (const type of MOVES) document.addEventListener(type, later, options);
  window.addEventListener("resize", later);
  window.visualViewport?.addEventListener("resize", later);
  window.visualViewport?.addEventListener("scroll", later);
  return () => {
    cancelAnimationFrame(pending);
    sizes?.disconnect();
    for (const type of MOVES) document.removeEventListener(type, later, options);
    window.removeEventListener("resize", later);
    window.visualViewport?.removeEventListener("resize", later);
    window.visualViewport?.removeEventListener("scroll", later);
    frame.style.left = "";
    frame.style.top = "";
    frame.style.clipPath = "";
  };
}
