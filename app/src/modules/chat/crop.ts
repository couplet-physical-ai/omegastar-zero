export interface CropState {
  zoom: number;
  dx: number;
  dy: number;
}

export interface Rect {
  x: number;
  y: number;
  size: number;
}

/** Scale at zoom 1: the image covers the square viewport. */
export function coverScale(width: number, height: number, viewport: number): number {
  return viewport / Math.min(width, height);
}

/** Keeps the pan inside the image so the square never shows empty space. */
export function clampCrop(width: number, height: number, viewport: number, crop: CropState): CropState {
  const zoom = Math.min(4, Math.max(1, crop.zoom));
  const scale = coverScale(width, height, viewport) * zoom;
  const maxX = (width * scale - viewport) / 2;
  const maxY = (height * scale - viewport) / 2;
  return { zoom, dx: Math.min(maxX, Math.max(-maxX, crop.dx)) + 0, dy: Math.min(maxY, Math.max(-maxY, crop.dy)) + 0 };
}

/** The square of the source image the viewport shows, in source pixels. */
export function sourceRect(width: number, height: number, viewport: number, crop: CropState): Rect {
  const c = clampCrop(width, height, viewport, crop);
  const scale = coverScale(width, height, viewport) * c.zoom;
  const size = viewport / scale;
  return {
    x: (width * scale - viewport) / 2 / scale - c.dx / scale,
    y: (height * scale - viewport) / 2 / scale - c.dy / scale,
    size,
  };
}
