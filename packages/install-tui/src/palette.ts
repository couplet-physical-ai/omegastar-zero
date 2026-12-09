/**
 * Colours for terminals without truecolor.
 *
 * Over ssh and under sudo, `COLORTERM` does not reach the server, and terminals that do not answer OpenTUI's queries get 256 colours.
 * Left to the nearest-colour mapping, the steel-blue gradient snaps to lavender and cyan.
 * So every colour is snapped first to a curated subset of the xterm palette: greys, steel blues, greens, ambers and reds.
 */
import type { Rgb } from "./theme";

const LEVELS = [0, 95, 135, 175, 215, 255];

/** The standard xterm value of palette entry 16–255. */
export function xterm(index: number): Rgb {
  if (index >= 232) {
    const v = 8 + (index - 232) * 10;
    return [v, v, v];
  }
  const n = index - 16;
  return [LEVELS[Math.floor(n / 36)] ?? 0, LEVELS[Math.floor(n / 6) % 6] ?? 0, LEVELS[n % 6] ?? 0];
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** No purples, pinks, teals or cyans: they read as a different product next to the steel blue. */
export const CURATED: readonly number[] = [
  ...range(232, 255),
  16, 59, 102, 145, 188, 231,
  24, 25, 26, 32, 67, 68, 110, 111, 153,
  22, 28, 29, 35, 65, 71, 72, 107, 108, 114, 115, 150, 151,
  94, 130, 136, 172, 173, 178, 179, 180, 214, 215, 221, 222,
  88, 124, 131, 160, 167, 174, 196, 203, 209, 210,
];

type Lab = readonly [number, number, number];

function lab([r, g, b]: Rgb): Lab {
  const linear = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const [lr, lg, lb] = [linear(r), linear(g), linear(b)];
  const x = (lr * 0.4124 + lg * 0.3576 + lb * 0.1805) / 0.95047;
  const y = lr * 0.2126 + lg * 0.7152 + lb * 0.0722;
  const z = (lr * 0.0193 + lg * 0.1192 + lb * 0.9505) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}

const ENTRIES = CURATED.map((index) => ({ index, rgb: xterm(index), lab: lab(xterm(index)) }));
const snapped = new Map<number, Rgb>();

/** The curated palette colour nearest to `color` by eye (CIELAB distance). */
export function snap256(color: Rgb): Rgb {
  const key = (color[0] << 16) | (color[1] << 8) | color[2];
  const cached = snapped.get(key);
  if (cached) return cached;
  const target = lab(color);
  let best = ENTRIES[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const entry of ENTRIES) {
    const d = (entry.lab[0] - target[0]) ** 2 + (entry.lab[1] - target[1]) ** 2 + (entry.lab[2] - target[2]) ** 2;
    if (d < bestDistance) {
      bestDistance = d;
      best = entry;
    }
  }
  const result = best?.rgb ?? color;
  snapped.set(key, result);
  return result;
}
