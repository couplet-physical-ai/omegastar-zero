import { describe, expect, test } from "bun:test";
import { longestIncreasing } from "./lis.ts";

describe("yjs::lis", () => {
  test("lis_keeps_order", () => {
    expect(
      longestIncreasing([
        [0, 2],
        [1, 0],
        [2, 1],
        [3, 3],
      ]),
    ).toEqual([
      [1, 0],
      [2, 1],
      [3, 3],
    ]);
    expect(longestIncreasing([])).toEqual([]);
  });
});
