/** Where Access stacks its list above the detail panel (`access.css`). */
export const ONE_COLUMN = "(max-width: 980px)";

/**
 * On a one-column layout the detail panel sits under the list, often below the fold, so a tap on a role, person
 * or group would seem to do nothing. This brings the panel into view after the pick. It moves the focus
 * to its heading, unless the focus already went into the panel (a form that focuses its first field). `oneColumn`
 * is the media query under which the screen stacks its list above the panel. `heading: false` only scrolls, for a panel
 * that opens on a form rather than a heading (People's teams and departments).
 */
export function revealDetail(panel: HTMLElement | null, { oneColumn = ONE_COLUMN, heading: focusHeading = true }: { oneColumn?: string; heading?: boolean } = {}): void {
  if (!panel || typeof window.matchMedia !== "function" || !window.matchMedia(oneColumn).matches) return;
  requestAnimationFrame(() => {
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    panel.scrollIntoView?.({ block: "start", behavior: still ? "auto" : "smooth" });
    if (!focusHeading || panel.contains(document.activeElement)) return;
    const heading = panel.querySelector<HTMLElement>("h2");
    if (!heading) return;
    if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  });
}
