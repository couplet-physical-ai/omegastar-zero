/** The OpenTUI side: one full-screen renderable that paints the view into the renderer's frame buffer. */
import { type OptimizedBuffer, Renderable, type RenderContext, RGBA, TextAttributes } from "@opentui/core";

import { BOLD, type Canvas } from "./canvas";
import { snap256 } from "./palette";
import type { Rgb } from "./theme";

const colors = new Map<string, RGBA>();
const TRANSPARENT = RGBA.fromValues(0, 0, 0, 0);

function rgba(color: Rgb): RGBA {
  const key = color.join(",");
  let found = colors.get(key);
  if (!found) {
    found = RGBA.fromInts(color[0], color[1], color[2], 255);
    colors.set(key, found);
  }
  return found;
}

class BufferCanvas implements Canvas {
  constructor(
    private readonly buffer: OptimizedBuffer,
    readonly width: number,
    readonly height: number,
    private readonly snap: boolean,
  ) {}

  put(x: number, y: number, ch: string, fg: Rgb, bg: Rgb | null = null, attrs = 0): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const color = (c: Rgb) => rgba(this.snap ? snap256(c) : c);
    this.buffer.setCell(x, y, ch, color(fg), bg ? color(bg) : TRANSPARENT, attrs & BOLD ? TextAttributes.BOLD : 0);
  }
}

export class Screen extends Renderable {
  constructor(
    ctx: RenderContext,
    private readonly paint: (canvas: Canvas) => void,
    /** Snap every colour to the curated 256-colour palette. */
    public snap = false,
  ) {
    super(ctx, { id: "screen", position: "absolute", left: 0, top: 0, width: "100%", height: "100%" });
  }

  protected override renderSelf(buffer: OptimizedBuffer): void {
    this.paint(new BufferCanvas(buffer, Math.min(this.width, buffer.width), Math.min(this.height, buffer.height), this.snap));
  }
}
