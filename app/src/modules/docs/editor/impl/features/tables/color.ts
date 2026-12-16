// Pasted CSS colours (spreadsheet cell fills) mapped to the nearest doc colour token, or none for white/clear.
import type { ColorToken } from "../../../../schema/types";

export const CELL_TOKENS: ColorToken[] = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"];

const HUES: [ColorToken, number][] = [
  ["red", 0], ["orange", 26], ["yellow", 52], ["green", 135], ["teal", 175], ["blue", 212], ["purple", 268], ["pink", 325], ["red", 360],
];

const NAMED: Record<string, string> = {
  white: "#ffffff", black: "#000000", red: "#ff0000", orange: "#ffa500", yellow: "#ffff00", lime: "#00ff00", green: "#008000",
  teal: "#008080", aqua: "#00ffff", cyan: "#00ffff", blue: "#0000ff", navy: "#000080", purple: "#800080", fuchsia: "#ff00ff",
  magenta: "#ff00ff", pink: "#ffc0cb", gray: "#808080", grey: "#808080", silver: "#c0c0c0", maroon: "#800000", olive: "#808000",
  gold: "#ffd700", lightgray: "#d3d3d3", lightgrey: "#d3d3d3", lightblue: "#add8e6", lightgreen: "#90ee90", lightyellow: "#ffffe0",
};

type Rgba = [number, number, number, number];

function hex(v: string): Rgba | null {
  const m = /^#([0-9a-f]{3,8})$/i.exec(v);
  if (!m) return null;
  let h = m[1];
  if (h!.length === 3 || h!.length === 4) h = [...h!].map((c) => c + c).join("");
  if (h!.length !== 6 && h!.length !== 8) return null;
  const n = (i: number) => Number.parseInt(h!.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), h!.length === 8 ? n(6) / 255 : 1];
}

function rgbFn(v: string): Rgba | null {
  const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(v);
  if (!m) return null;
  const a = m[4] === undefined ? 1 : m[4].endsWith("%") ? Number.parseFloat(m[4]) / 100 : Number(m[4]);
  return [Number(m[1]), Number(m[2]), Number(m[3]), a];
}

/** One CSS colour value (hex, rgb(a), a common name); null for anything else, including "transparent". */
export function parseCssColor(raw: string): Rgba | null {
  const v = raw.trim().toLowerCase();
  return hex(v) ?? rgbFn(v) ?? (NAMED[v] ? hex(NAMED[v]) : null);
}

/** The first colour-looking token in a CSS `background` shorthand (Excel writes `background:#FFFF00`). */
export function colorInBackground(value: string): Rgba | null {
  const tokens = value.match(/#[0-9a-f]{3,8}\b|rgba?\([^)]*\)|\b[a-z]+\b/gi) ?? [];
  for (const t of tokens) {
    const c = parseCssColor(t);
    if (c) return c;
  }
  return null;
}

function hsl([r, g, b]: Rgba): [number, number, number] {
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

/** Nearest token by hue; near-white and fully transparent fills are "no colour", greys are gray. */
export function nearestToken(c: Rgba | null): ColorToken | null {
  if (!c || c[3] < 0.1) return null;
  const [h, s, l] = hsl(c);
  if (l > 0.96) return null;
  if (s < 0.12 || l < 0.1) return "gray";
  let best: ColorToken = "gray";
  let dist = Infinity;
  for (const [token, hue] of HUES) {
    const d = Math.abs(h - hue);
    if (d < dist) [best, dist] = [token, d];
  }
  return best;
}
