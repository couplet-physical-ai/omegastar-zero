import { describe, expect, it } from "vitest";

import { scaledSizes, textScale } from "./dynamicType";

describe("Dynamic Type", () => {
  it("scales from the system body size, within limits", () => {
    expect(textScale(17)).toBe(1);
    expect(textScale(19)).toBe(1.12);
    expect(textScale(14)).toBe(0.85);
    expect(textScale(40)).toBe(1.5);
    expect(textScale(Number.NaN)).toBe(1);
    expect(textScale(0)).toBe(1);
  });

  it("rewrites every text size token", () => {
    expect(scaledSizes(1)).toEqual([
      ["--fs-xs", "11px"],
      ["--fs-sm", "12px"],
      ["--fs", "13px"],
      ["--fs-md", "14px"],
      ["--fs-lg", "16px"],
      ["--fs-xl", "20px"],
      ["--fs-2xl", "24px"],
    ]);
    expect(scaledSizes(1.12)[3]).toEqual(["--fs-md", "15.7px"]);
  });
});
