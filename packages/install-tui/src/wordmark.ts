import { fonts } from "@opentui/core";

import type { Canvas } from "./canvas";
import { BOLD, write } from "./canvas";
import { mix, type Theme } from "./theme";

/** One cell of a rendered word: a face stroke, a shadow stroke, or empty. */
interface Stroke {
  ch: string;
  shade: boolean;
  /** Which word of the text the stroke belongs to, from 0. */
  word: number;
}

export interface Rendered {
  rows: Stroke[][];
  width: number;
  height: number;
}

type FontName = "block" | "tiny";

interface FontData {
  lines: number;
  letterspace: string[];
  chars: Record<string, string[]>;
}

const fontData = (name: FontName): FontData => (fonts as unknown as Record<FontName, FontData>)[name];

/** Splits one glyph row like `<c1>██</c1><c2>╗</c2>` into strokes; `<c2>` marks shadow. */
function strokes(row: string, word: number): Stroke[] {
  const out: Stroke[] = [];
  let shade = false;
  for (const part of row.split(/(<\/?c\d>)/)) {
    if (part.startsWith("<")) {
      shade = part === "<c2>";
      continue;
    }
    for (const ch of part) out.push({ ch, shade: shade && ch !== " ", word });
  }
  return out;
}

/** Renders `text` in one of the bundled terminal fonts. */
export function render(text: string, name: FontName): Rendered {
  const font = fontData(name);
  const rows: Stroke[][] = Array.from({ length: font.lines }, () => []);
  let word = 0;
  [...text].forEach((ch, index) => {
    if (ch === " ") word++;
    const glyph = font.chars[ch] ?? font.chars[ch.toUpperCase()] ?? font.chars[" "] ?? [];
    const width = Math.max(...glyph.map((line) => strokes(line, word).length));
    rows.forEach((row, line) => {
      const cells = strokes(glyph[line] ?? "", word);
      while (cells.length < width) cells.push({ ch: " ", shade: false, word });
      if (index > 0) row.push(...[...(font.letterspace[line] ?? "")].map((ch) => ({ ch, shade: false, word })));
      row.push(...cells);
    });
  });
  return { rows, width: Math.max(...rows.map((row) => row.length)), height: font.lines };
}

export type Variant = "full" | "split" | "tiny" | "text";

const FULL = render("OMEGASTAR ZERO", "block");
const SPLIT = render("OMEGASTAR", "block");
const TINY = render("OMEGASTAR ZERO", "tiny");
const SPLIT_TAG = "Z E R O";

/** The biggest wordmark that fits `width` columns and leaves room for the rest of a `height`-row screen. */
export function variantFor(width: number, height: number): Variant {
  if (width >= FULL.width && height >= 40) return "full";
  if (width >= SPLIT.width + 3 + SPLIT_TAG.length && height >= 38) return "split";
  if (width >= TINY.width) return "tiny";
  return "text";
}

export function size(variant: Variant): { width: number; height: number } {
  switch (variant) {
    case "full":
      return { width: FULL.width, height: FULL.height };
    case "split":
      return { width: SPLIT.width + 3 + SPLIT_TAG.length, height: SPLIT.height };
    case "tiny":
      return { width: TINY.width, height: TINY.height };
    case "text":
      return { width: "OMEGASTAR ZERO".length, height: 1 };
  }
}

/**
 * Paints a rendered word with a soft diagonal gradient: cool grey at the left, steel blue at the right.
 * Without gradients (256 colours) the words are two-tone instead: the first grey, the rest steel blue, shadows grey.
 */
function paint(canvas: Canvas, x: number, y: number, word: Rendered, theme: Theme, span: number): void {
  word.rows.forEach((row, line) => {
    row.forEach((stroke, col) => {
      if (stroke.ch === " ") return;
      const t = (col + line * 1.5) / Math.max(1, span + word.height * 1.5);
      const color = !theme.gradients
        ? stroke.shade
          ? theme.shadeFrom
          : stroke.word === 0
            ? theme.markFrom
            : theme.markTo
        : stroke.shade
          ? mix(theme.shadeFrom, theme.shadeTo, t)
          : mix(theme.markFrom, theme.markTo, t);
      canvas.put(x + col, y + line, stroke.ch, color);
    });
  });
}

export function drawWordmark(canvas: Canvas, x: number, y: number, variant: Variant, theme: Theme): void {
  switch (variant) {
    case "full":
      paint(canvas, x, y, FULL, theme, FULL.width);
      return;
    case "split": {
      const span = SPLIT.width + 3 + SPLIT_TAG.length;
      paint(canvas, x, y, SPLIT, theme, span);
      write(canvas, x + SPLIT.width + 3, y + SPLIT.height - 2, SPLIT_TAG, theme.markTo, { attrs: BOLD });
      return;
    }
    case "tiny":
      paint(canvas, x, y, TINY, theme, TINY.width);
      return;
    case "text":
      write(canvas, x, y, "OMEGASTAR", theme.markFrom, { attrs: BOLD });
      write(canvas, x + 10, y, "ZERO", theme.markTo, { attrs: BOLD });
  }
}
