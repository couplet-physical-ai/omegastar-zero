// Hover or keyboard focus resting on a page link for a moment warms that page, so the click opens at once.
// warmPage in pages/page/open.ts says what a warm-up loads. It never counts a visit.
// A touch has no hover: the press warms the page at once.

import { warmPage } from "../../../pages/page/open";

export const WARM_MS = 120;

let timer: ReturnType<typeof setTimeout> | undefined;
let waiting: string | null = null;

export function warm(id: string) {
  warmPage(id);
}

/** Warm `id` once the pointer or focus has stayed on it for WARM_MS. */
export function warmSoon(id: string) {
  if (waiting === id) return;
  cancelWarm();
  waiting = id;
  timer = setTimeout(() => {
    waiting = null;
    warm(id);
  }, WARM_MS);
}

/** A press on `id`: a touch or a pen warms it at once (no hover came first); a mouse already warmed it. */
export function warmOnPress(id: string, pointerType: string) {
  if (pointerType === "mouse") return;
  cancelWarm();
  warm(id);
}

/** Stop waiting (for `id` only, when given). */
export function cancelWarm(id?: string) {
  if (id && waiting !== id) return;
  clearTimeout(timer);
  waiting = null;
}
