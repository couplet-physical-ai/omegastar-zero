export interface SquareCrop {
  x: number;
  y: number;
  size: number;
}

export function squareCrop(
  width: number,
  height: number,
  zoom = 1,
  offsetX = 0,
  offsetY = 0,
): SquareCrop {
  const safeWidth = Math.max(1, width);
  const safeHeight = Math.max(1, height);
  const safeZoom = Math.max(1, zoom);
  const size = Math.min(safeWidth, safeHeight) / safeZoom;
  const maxX = safeWidth - size;
  const maxY = safeHeight - size;
  const x = Math.min(maxX, Math.max(0, maxX / 2 + offsetX * maxX / 2));
  const y = Math.min(maxY, Math.max(0, maxY / 2 + offsetY * maxY / 2));
  return { x, y, size };
}
