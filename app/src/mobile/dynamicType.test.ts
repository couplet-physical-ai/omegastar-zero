import { describe, expect, it } from "vitest";

import { readBases, scaledSizes, TEXT_SIZES, textScale } from "./dynamicType";

describe("Dynamic Type", () => {
  it("scales from the system body size, within limits", () => {
    expect(textScale(17)).toBe(1);
    expect(textScale(19)).toBe(1.12);
    expect(textScale(14)).toBe(0.85);
    expect(textScale(40)).toBe(1.5);
    expect(textScale(Number.NaN)).toBe(1);
    expect(textScale(0)).toBe(1);
  });

  it("reads the pixel sizes the stylesheet declares and skips the rest", () => {
    const declared: Record<string, string> = { "--fs-xs": " 11px", "--fs": "13.5px", "--fs-lg": "1rem", "--fs-xl": "0px" };
    const bases = readBases((name) => declared[name] ?? "");
    expect([...bases]).toEqual([
      ["--fs-xs", 11],
      ["--fs", 13.5],
    ]);
    expect(TEXT_SIZES).toContain("--fs-3xl");
  });

  it("rewrites each size by the scale", () => {
    const bases = new Map([
      ["--fs", 13.5],
      ["--fs-md", 14],
    ]);
    expect(scaledSizes(bases, 1)).toEqual([
      ["--fs", "13.5px"],
      ["--fs-md", "14px"],
    ]);
    expect(scaledSizes(bases, 1.12)).toEqual([
      ["--fs", "15.1px"],
      ["--fs-md", "15.7px"],
    ]);
  });
});
