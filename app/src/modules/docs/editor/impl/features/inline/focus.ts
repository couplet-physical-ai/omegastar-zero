// Focus inside a popover once it is shown: ui/Popover mounts hidden until positioned, and hidden elements
// refuse focus (so `autoFocus` alone is lost). Retries for a few frames, only while opening.
import { useLayoutEffect, type DependencyList } from "react";

const shown = (el: HTMLElement) => getComputedStyle(el).visibility === "visible" && el.isConnected;

export function useShownFocus(get: () => HTMLElement | null | undefined, deps: DependencyList, enabled = true): void {
  useLayoutEffect(() => {
    if (!enabled) return;
    let frame = 0;
    let tries = 0;
    const tick = () => {
      // oxlint-disable-next-line react/exhaustive-effect-dependencies, react-hooks/exhaustive-deps -- deps chosen on purpose; left out on purpose: a change there needs no re-run
      const el = get();
      if (el && shown(el)) el.focus({ preventScroll: true });
      else if (++tries < 30) frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- callers pass their deps through
  }, [enabled, ...deps]);
}
