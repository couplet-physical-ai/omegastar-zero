import { describe, expect, it } from "vitest";

import { squareCrop } from "./crop";

describe("squareCrop", () => {
  it("returns a centered square crop for a landscape image", () => {
    expect(squareCrop(1600, 900)).toEqual({ x: 350, y: 0, size: 900 });
  });

  it("applies zoom and clamps offsets to the image bounds", () => {
    expect(squareCrop(1000, 800, 2, 1, -1)).toEqual({ x: 600, y: 0, size: 400 });
  });

  it("keeps invalid dimensions and zooms within a usable square", () => {
    expect(squareCrop(0, -5, 0)).toEqual({ x: 0, y: 0, size: 1 });
  });
});
