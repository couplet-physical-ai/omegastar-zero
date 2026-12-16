// Keyboard focus requests that survive a late mount: Mod-Alt-o can arrive before a lazy bar exists or while it is
// still hidden for positioning, so the request is retried every frame for a short window instead of dropped.
export const FOCUS_WINDOW_MS = 1000;

/** Retries `get()` → focus each frame until it holds focus, `until` (Date.now ms) passes or `allowed()` turns false. */
export function focusWhenReady(get: () => HTMLElement | null | undefined, allowed: () => boolean, until: number, done?: () => void): () => void {
  let frame = 0;
  const attempt = () => {
    if (!allowed()) return;
    const el = get();
    el?.focus({ preventScroll: true });
    if (el && document.activeElement === el) return done?.();
    if (Date.now() < until) frame = requestAnimationFrame(attempt);
  };
  attempt();
  return () => cancelAnimationFrame(frame);
}

/** Focus may still be moved for the editor: it sits in the editor, in `layer`, or nowhere in particular. */
export function focusIsFree(editorDom: HTMLElement, layer?: Element | null): boolean {
  const a = document.activeElement;
  return !a || a === document.body || editorDom.contains(a) || !!layer?.contains(a);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
