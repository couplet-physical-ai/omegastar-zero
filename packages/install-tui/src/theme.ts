/** Colours. Neutral greys, one steel-blue accent, and status colours used only for glyphs and status words. */

import { snap256 } from "./palette";

export type Rgb = readonly [number, number, number];

export interface Theme {
  mode: "dark" | "light";
  /** False on 256-colour terminals: bars are one colour and the wordmark steps letter by letter. */
  gradients: boolean;
  /** Primary text. */
  fg: Rgb;
  /** Secondary text: details, values. */
  dim: Rgb;
  /** Tertiary text: pending steps, labels, hints. */
  faint: Rgb;
  /** Hairlines between sections. */
  rule: Rgb;
  /** The neutral frame around the pairing code. */
  frame: Rgb;
  /** The pairing code itself. */
  code: Rgb;
  /** Running work: spinner, bar fill. */
  accent: Rgb;
  /** The far end of the bar fill gradient. */
  accentHi: Rgb;
  /** Unfilled part of a bar. */
  track: Rgb;
  ok: Rgb;
  warn: Rgb;
  err: Rgb;
  /** Wordmark face gradient, left to right. */
  markFrom: Rgb;
  markTo: Rgb;
  /** Wordmark shadow strokes, left to right. */
  shadeFrom: Rgb;
  shadeTo: Rgb;
}

const hex = (value: string): Rgb => {
  const n = Number.parseInt(value.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

export const DARK: Theme = {
  mode: "dark",
  gradients: true,
  fg: hex("#d6dbe2"),
  dim: hex("#949ca6"),
  faint: hex("#636a74"),
  rule: hex("#30353c"),
  frame: hex("#4a5059"),
  code: hex("#f1f4f8"),
  accent: hex("#6f9bd1"),
  accentHi: hex("#a7c5ec"),
  track: hex("#23272d"),
  ok: hex("#87c59b"),
  warn: hex("#e2b66f"),
  err: hex("#ee8579"),
  markFrom: hex("#c3c9d1"),
  markTo: hex("#6b93c6"),
  shadeFrom: hex("#4a525d"),
  shadeTo: hex("#36496a"),
};

export const LIGHT: Theme = {
  mode: "light",
  gradients: true,
  fg: hex("#1c2026"),
  dim: hex("#535b65"),
  faint: hex("#878e97"),
  rule: hex("#d3d7dc"),
  frame: hex("#a9b0b9"),
  code: hex("#0e1217"),
  accent: hex("#2a66ad"),
  accentHi: hex("#6592c9"),
  track: hex("#e3e6ea"),
  ok: hex("#2b7d44"),
  warn: hex("#9a6400"),
  err: hex("#bf3a2b"),
  markFrom: hex("#5d6672"),
  markTo: hex("#285b96"),
  shadeFrom: hex("#c4cad2"),
  shadeTo: hex("#b3c1d3"),
};

export function mix(from: Rgb, to: Rgb, t: number): Rgb {
  const k = Math.min(1, Math.max(0, t));
  return [
    Math.round(from[0] + (to[0] - from[0]) * k),
    Math.round(from[1] + (to[1] - from[1]) * k),
    Math.round(from[2] + (to[2] - from[2]) * k),
  ];
}

/** The theme for a 256-colour terminal: every colour an exact curated palette entry, no gradients. */
export function for256(theme: Theme): Theme {
  const out: Record<string, unknown> = { ...theme, gradients: false };
  for (const [key, value] of Object.entries(theme)) if (Array.isArray(value)) out[key] = snap256(value as unknown as Rgb);
  return out as unknown as Theme;
}
