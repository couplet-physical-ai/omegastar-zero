// Popovers stay hidden until they are positioned, and hidden elements cannot take focus: retry for a few frames.
export function focusSoon(get: () => HTMLElement | null | undefined, tries = 12): () => void {
  let frame = 0;
  const tick = (left: number) => {
    const el = get();
    el?.focus({ preventScroll: true });
    if ((el && document.activeElement === el) || left <= 0) return;
    frame = requestAnimationFrame(() => tick(left - 1));
  };
  tick(tries);
  return () => cancelAnimationFrame(frame);
}
