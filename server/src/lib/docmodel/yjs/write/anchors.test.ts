import { describe, expect, test } from "bun:test";
import { heaviestIncreasing } from "./anchors.ts";

describe("anchors", () => {
  test("a_heavy_pair_beats_a_longer_run", () => {
    const p: [number, number, number][] = [
      [0, 2, 1],
      [1, 0, 9],
      [2, 1, 1],
      [3, 3, 1],
    ];
    expect(heaviestIncreasing(p)).toEqual([
      [1, 0],
      [2, 1],
      [3, 3],
    ]);
    const q: [number, number, number][] = [
      [0, 3, 9],
      [1, 0, 1],
      [2, 1, 1],
      [3, 2, 1],
    ];
    expect(heaviestIncreasing(q)).toEqual([[0, 3]]);
    const sameK: [number, number, number][] = [
      [0, 0, 1],
      [0, 1, 1],
    ];
    expect(heaviestIncreasing(sameK).length).toBe(1);
    expect(heaviestIncreasing([])).toEqual([]);
  });
});
