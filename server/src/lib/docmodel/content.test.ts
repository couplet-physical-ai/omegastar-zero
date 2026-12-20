import { describe, expect, test } from "bun:test";
import { ContentExpr } from "./content.ts";

function resolve(n: string): number[] | undefined {
  switch (n) {
    case "paragraph":
      return [0];
    case "heading":
      return [1];
    case "block":
      return [0, 1, 2];
    case "column":
      return [3];
    case "tableCell":
      return [4];
    case "tableHeader":
      return [5];
    default:
      return undefined;
  }
}

function compiles(s: string): boolean {
  try {
    ContentExpr.compile(s, resolve);
    return true;
  } catch {
    return false;
  }
}

const c = (s: string): ContentExpr => ContentExpr.compile(s, resolve);

describe("content", () => {
  test("expressions_match_like_prosemirror", () => {
    expect(c("block+").matches([0, 1, 2])).toBe(true);
    expect(c("block+").matches([])).toBe(false);
    expect(c("paragraph block*").matches([0])).toBe(true);
    expect(c("paragraph block*").matches([1, 0])).toBe(false);
    expect(c("column{2,3}").matches([3, 3])).toBe(true);
    expect(c("column{2,3}").matches([3, 3, 3])).toBe(true);
    expect(c("column{2,3}").matches([3])).toBe(false);
    expect(c("column{2,3}").matches([3, 3, 3, 3])).toBe(false);
    expect(c("(tableCell | tableHeader)*").matches([4, 5, 4])).toBe(true);
    expect(c("(tableCell | tableHeader)*").allowsEmpty()).toBe(true);
    expect(compiles("nope+")).toBe(false);
    expect(compiles("column{2,999}")).toBe(false);
  });

  test("fill_finds_the_shortest_completion", () => {
    const e = ContentExpr.compile("paragraph block*", resolve);
    expect(e.fillEnd(e.start(), () => true)).toEqual([0]);
    const cols = ContentExpr.compile("column{2,3}", resolve);
    expect(cols.fillEnd(cols.start(), () => true)).toEqual([3, 3]);
  });
});
