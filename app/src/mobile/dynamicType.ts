// Dynamic Type in the iPhone app: the text sizes follow the size the person picked in iOS
// Settings, within limits that keep the dense layouts readable.

import { isIos } from "./native";

/** The body size WebKit gives `-apple-system-body` at the default iOS text size. */
export const DEFAULT_BODY_PX = 17;

/** The design's text sizes in pixels at the default size (`styles/tokens.css`). */
export const TEXT_SIZES: Readonly<Record<string, number>> = {
  "--fs-xs": 11,
  "--fs-sm": 12,
  "--fs": 13,
  "--fs-md": 14,
  "--fs-lg": 16,
  "--fs-xl": 20,
  "--fs-2xl": 24,
};

/** The scale for a system body size, held between 0.85 and 1.5. */
export function textScale(bodyPx: number): number {
  if (!Number.isFinite(bodyPx) || bodyPx <= 0) return 1;
  return Math.min(1.5, Math.max(0.85, Math.round((bodyPx / DEFAULT_BODY_PX) * 100) / 100));
}

/** The token values for `scale`, rounded to a tenth of a pixel. */
export function scaledSizes(scale: number): Array<[string, string]> {
  return Object.entries(TEXT_SIZES).map(([name, px]) => [name, `${Math.round(px * scale * 10) / 10}px`]);
}

/** Measures the system body size now and whenever the app comes back to the front. */
export function followDynamicType(): void {
  if (!isIos()) return;
  const probe = document.createElement("span");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;font:-apple-system-body";
  probe.textContent = "A";
  document.body.append(probe);
  const update = () => {
    for (const [name, value] of scaledSizes(textScale(Number.parseFloat(getComputedStyle(probe).fontSize)))) {
      document.documentElement.style.setProperty(name, value);
    }
  };
  update();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") update();
  });
}
