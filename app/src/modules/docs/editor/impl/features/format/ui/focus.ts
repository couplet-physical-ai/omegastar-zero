// Popovers paint hidden until they are positioned, and a hidden element cannot take focus: retry for a few frames.
const MAX_FRAMES = 20;

export function focusWhenShown(target: () => HTMLElement | null | undefined, select = false): () => void {
  let frame = 0;
  let tries = 0;
  const run = () => {
    const el = target();
    el?.focus({ preventScroll: true });
    if (el && document.activeElement === el) {
      if (select && el instanceof HTMLInputElement) el.select();
      return;
    }
    tries += 1;
    if (tries < MAX_FRAMES) frame = requestAnimationFrame(run);
  };
  run();
  return () => cancelAnimationFrame(frame);
}
