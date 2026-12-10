// Dynamic Type in the iPhone app: the text sizes follow the size the person picked in iOS
// Settings, within limits that keep the dense layouts readable.

import { isIos } from "./native";

/** The body size WebKit gives `-apple-system-body` at the default iOS text size. */
export const DEFAULT_BODY_PX = 17;

/** The design's text size tokens (`styles/tokens.css`); their base values are read at startup. */
export const TEXT_SIZES: readonly string[] = ["--fs-xs", "--fs-sm", "--fs", "--fs-md", "--fs-lg", "--fs-xl", "--fs-2xl", "--fs-3xl"];

/** The scale for a system body size, held between 0.85 and 1.5. */
export function textScale(bodyPx: number): number {
  if (!Number.isFinite(bodyPx) || bodyPx <= 0) return 1;
  return Math.min(1.5, Math.max(0.85, Math.round((bodyPx / DEFAULT_BODY_PX) * 100) / 100));
}

/** The token values for `scale` from their base sizes in pixels, rounded to a tenth of a pixel. */
export function scaledSizes(bases: ReadonlyMap<string, number>, scale: number): Array<[string, string]> {
  return [...bases].map(([name, px]) => [name, `${Math.round(px * scale * 10) / 10}px`]);
}

/** The base sizes the stylesheet declares, read before any scaling; tokens that are not pixel values are left out. */
export function readBases(read: (name: string) => string): Map<string, number> {
  const bases = new Map<string, number>();
  for (const name of TEXT_SIZES) {
    const value = read(name).trim();
    const px = value.endsWith("px") ? Number.parseFloat(value) : Number.NaN;
    if (Number.isFinite(px) && px > 0) bases.set(name, px);
  }
  return bases;
}

/** Measures the system body size now and whenever the app comes back to the front. */
export function followDynamicType(): void {
  if (!isIos()) return;
  const probe = document.createElement("span");
  probe.setAttribute("aria-hidden", "true");
  // Pinned to the top corner. Below the full-height root it made the page one line taller.
  // iOS then left the page scrolled by that line once the keyboard closed.
  probe.style.cssText = "position:absolute;top:0;left:0;visibility:hidden;pointer-events:none;font:-apple-system-body";
  probe.textContent = "A";
  document.body.append(probe);
  const root = getComputedStyle(document.documentElement);
  const bases = readBases((name) => root.getPropertyValue(name));
  const update = () => {
    for (const [name, value] of scaledSizes(bases, textScale(Number.parseFloat(getComputedStyle(probe).fontSize)))) {
      document.documentElement.style.setProperty(name, value);
    }
  };
  update();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") update();
  });
}
