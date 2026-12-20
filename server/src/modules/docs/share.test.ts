import { describe, expect, test } from "bun:test";

import { Level } from "./caller.ts";
import { added } from "./share.ts";

const u128 = (n: number) => {
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const key = (id: string): string => `person:${id}`;

describe("share", () => {
  test("only newly named people count once", () => {
    const a = u128(0xa);
    const b = u128(0xb);
    const before: [string, Level][] = [
      [key(a), Level.View],
      ["everyone", Level.View],
    ];
    const after: [string, Level][] = [
      [key(a), Level.Edit],
      [key(b), Level.Comment],
      [key(b), Level.Edit],
      ["everyone", Level.View],
      ["department:x", Level.View],
      ["person:not-a-uuid", Level.View],
    ];
    expect(added(before, after)).toEqual([[b, Level.Comment]]);
    expect(added(after, before)).toEqual([]);
    expect(added([], [[key(a), Level.View]])).toEqual([[a, Level.View]]);
  });
});
