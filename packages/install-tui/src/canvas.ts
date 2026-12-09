import type { Rgb } from "./theme";

export const BOLD = 1;

/** A grid of one-column cells. `bg` null keeps the terminal's own background. */
export interface Canvas {
  readonly width: number;
  readonly height: number;
  put(x: number, y: number, ch: string, fg: Rgb, bg?: Rgb | null, attrs?: number): void;
}

export interface WriteOptions {
  bg?: Rgb | null;
  attrs?: number;
  /** Cut the text to this many columns, ending in an ellipsis. */
  max?: number;
}

/** Cuts `text` to `max` columns, ending in an ellipsis when it was longer. */
export function fit(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  if (max <= 0) return "";
  return `${chars.slice(0, max - 1).join("")}…`;
}

/** Writes `text` at (x, y); returns the column after it. */
export function write(canvas: Canvas, x: number, y: number, text: string, fg: Rgb, options: WriteOptions = {}): number {
  const shown = options.max === undefined ? text : fit(text, options.max);
  let col = x;
  for (const ch of shown) {
    canvas.put(col, y, ch, fg, options.bg ?? null, options.attrs ?? 0);
    col += 1;
  }
  return col;
}

/** Writes `text` so it ends at column `right` (exclusive); returns its first column. */
export function writeRight(canvas: Canvas, right: number, y: number, text: string, fg: Rgb, options: WriteOptions = {}): number {
  const x = right - [...text].length;
  write(canvas, x, y, text, fg, options);
  return x;
}

export function hline(canvas: Canvas, x: number, y: number, width: number, fg: Rgb, ch = "─"): void {
  for (let col = x; col < x + width; col += 1) canvas.put(col, y, ch, fg);
}

export function vline(canvas: Canvas, x: number, y: number, height: number, fg: Rgb, ch = "│"): void {
  for (let row = y; row < y + height; row += 1) canvas.put(x, row, ch, fg);
}

/** Splits `text` into lines of at most `width` columns at spaces, cutting words longer than a line. */
export function wrap(text: string, width: number): string[] {
  const size = Math.max(1, width);
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      let rest = word;
      while ([...rest].length > size) {
        if (line) {
          lines.push(line);
          line = "";
        }
        lines.push([...rest].slice(0, size).join(""));
        rest = [...rest].slice(size).join("");
      }
      if (!line) line = rest;
      else if ([...line].length + 1 + [...rest].length <= size) line = `${line} ${rest}`;
      else {
        lines.push(line);
        line = rest;
      }
    }
    lines.push(line);
  }
  return lines;
}

interface Cell {
  ch: string;
  fg: Rgb;
  bg: Rgb | null;
  attrs: number;
}

const BLANK: Rgb = [0, 0, 0];

/** An in-memory canvas: what tests and the frame dumper draw on. */
export class GridCanvas implements Canvas {
  readonly cells: Cell[][];

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.cells = Array.from({ length: height }, () => Array.from({ length: width }, () => ({ ch: " ", fg: BLANK, bg: null, attrs: 0 })));
  }

  put(x: number, y: number, ch: string, fg: Rgb, bg: Rgb | null = null, attrs = 0): void {
    const row = this.cells[y];
    if (!row || x < 0 || x >= this.width) return;
    row[x] = { ch, fg, bg, attrs };
  }

  cell(x: number, y: number): Cell | undefined {
    return this.cells[y]?.[x];
  }

  line(y: number): string {
    return (this.cells[y] ?? []).map((cell) => cell.ch).join("");
  }

  toText(): string {
    return this.cells.map((row) => row.map((cell) => cell.ch).join("").trimEnd()).join("\n");
  }

  /** Truecolour ANSI, one line per row. */
  toAnsi(): string {
    const out: string[] = [];
    for (const row of this.cells) {
      let line = "";
      let last = "";
      for (const cell of row) {
        const style = `${cell.attrs & BOLD ? "1;" : ""}38;2;${cell.fg.join(";")}${cell.bg ? `;48;2;${cell.bg.join(";")}` : ""}`;
        if (style !== last) {
          line += `\x1b[0;${style}m`;
          last = style;
        }
        line += cell.ch;
      }
      out.push(`${line}\x1b[0m`);
    }
    return out.join("\n");
  }
}
