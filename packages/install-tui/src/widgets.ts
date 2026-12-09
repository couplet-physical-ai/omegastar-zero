import type { Canvas } from "./canvas";
import { mix, type Rgb } from "./theme";

/** Left-aligned partial blocks, one to seven eighths of a cell. */
const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];

export interface BarColors {
  from: Rgb;
  to: Rgb;
  track: Rgb;
  /** One colour (`from`) instead of a gradient. */
  flat?: boolean;
}

/** The cells of a bar `width` columns wide filled to `fraction`, to one eighth of a cell. */
export function barCells(width: number, fraction: number): string[] {
  const eighths = Math.round(Math.min(1, Math.max(0, fraction)) * width * 8);
  const full = Math.floor(eighths / 8);
  const cells: string[] = [];
  for (let col = 0; col < width; col += 1) {
    if (col < full) cells.push("█");
    else if (col === full) cells.push(EIGHTHS[eighths % 8] || " ");
    else cells.push(" ");
  }
  return cells;
}

/** A smooth horizontal bar; the fill shades from `from` to `to` along the bar's full length. */
export function drawBar(canvas: Canvas, x: number, y: number, width: number, fraction: number, colors: BarColors): void {
  barCells(width, fraction).forEach((ch, col) => {
    const fill = colors.flat ? colors.from : mix(colors.from, colors.to, width > 1 ? col / (width - 1) : 1);
    canvas.put(x + col, y, ch, fill, colors.track);
  });
}

export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const SPINNER_FPS = 12;

/** The spinner frame for `seconds` of running time. */
export function spinnerFrame(seconds: number): string {
  return SPINNER[Math.floor(Math.max(0, seconds) * SPINNER_FPS) % SPINNER.length] ?? "⠋";
}

/** `1.2 GB`, `640 MB`. Input in megabytes. */
export function megabytes(mb: number): string {
  if (mb >= 1000) return `${(mb / 1000).toFixed(mb >= 10_000 ? 0 : 2)} GB`;
  return `${Math.round(mb)} MB`;
}

/** `1m 05s`, `42s`, `1h 02m`. */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** `04:12` or `1:04:12`. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mm}:${ss}` : `${mm}:${ss}`;
}
