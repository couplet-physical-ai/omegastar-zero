import { describe, expect, test } from "bun:test";
import { derivedBlockId, isBlockId, newBlockId, slug } from "./ids.ts";

describe("ids", () => {
  test("ids_are_short_valid_and_distinct", () => {
    const a = newBlockId();
    expect(a.length).toBe(10);
    expect(isBlockId(a)).toBe(true);
    expect(a).not.toBe(newBlockId());
    const d = derivedBlockId(42, 7);
    expect(isBlockId(d)).toBe(true);
    expect(d).toBe(derivedBlockId(42, 7));
    expect(d).not.toBe(derivedBlockId(42, 8));
    expect(slug("Q3 Plan: Goals & risks!")).toBe("q3-plan-goals-risks");
  });
});
