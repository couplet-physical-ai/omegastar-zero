// Image alignment glyphs drawn in lucide's grammar (24 grid, 2 px round strokes): a box among text lines.
import type { ReactNode } from "react";

function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

const box = (x: number, w: number, y = 7, h = 10) => <rect x={x} y={y} width={w} height={h} rx={2} />;
const line = (x1: number, x2: number, y: number) => <path d={`M${x1} ${y}H${x2}`} />;

export const AlignImageLeft = () => <Glyph>{line(3, 21, 3)}{box(3, 10)}{line(3, 21, 21)}</Glyph>;
export const AlignImageCenter = () => <Glyph>{line(3, 21, 3)}{box(7, 10)}{line(3, 21, 21)}</Glyph>;
export const AlignImageRight = () => <Glyph>{line(3, 21, 3)}{box(11, 10)}{line(3, 21, 21)}</Glyph>;
export const WrapImageLeft = () => <Glyph>{box(3, 8, 4, 9)}{line(15, 21, 5)}{line(15, 21, 9)}{line(15, 21, 13)}{line(3, 21, 18)}</Glyph>;
export const WrapImageRight = () => <Glyph>{box(13, 8, 4, 9)}{line(3, 9, 5)}{line(3, 9, 9)}{line(3, 9, 13)}{line(3, 21, 18)}</Glyph>;
export const ImageWide = () => <Glyph>{line(7, 17, 3)}{box(3, 18)}{line(7, 17, 21)}</Glyph>;
export const ImageFull = () => <Glyph>{line(8, 16, 3)}{box(1, 22)}{line(8, 16, 21)}</Glyph>;
