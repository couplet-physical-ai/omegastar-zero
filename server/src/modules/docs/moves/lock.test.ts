import { describe, expect, test } from "bun:test";

import { MAX_UUID, NIL_UUID, uuidFromU128 } from "../../../core/index.ts";

import { fits, key, keySet, tooDeep, treeBusy, walked } from "./lock.ts";

describe("moves::lock", () => {
  test("locks go in key order once each", () => {
    const a = uuidFromU128((1n << 70n) | 5n);
    const b = uuidFromU128(9n);
    const ks = keySet([a, b]);
    expect(ks.toSorted((x, y) => x - y)).toEqual(ks);
    expect(keySet([b, a])).toEqual(ks);
    expect(keySet([a, a])).toEqual([key(a)]);
    expect(key(uuidFromU128(3n))).toBe(3);
    expect(key(uuidFromU128((3n << 32n) | 1n))).toBe(2);
    expect(key(uuidFromU128((1n << 64n) | (1n << 96n)))).toBe(0);
    expect(key(uuidFromU128(0xffff_ffffn))).toBe(-1);
    expect(key(uuidFromU128((2n << 96n) | (1n << 32n) | 7n))).toBe(4);
  });

  test("depth is refused at the bound not before", () => {
    expect(() => fits(null, 99)).not.toThrow();
    expect(() => fits(null, 100)).toThrow();
    expect(() => fits(97, 1)).not.toThrow();
    expect(() => fits(98, 1)).toThrow();
    expect(() => fits(0, 98)).not.toThrow();
    expect(() => fits(2_147_483_647, 0)).toThrow();
  });

  test("a walk that reaches the bound is an error", () => {
    const ok = walked([
      [NIL_UUID, 0],
      [MAX_UUID, 99],
    ]);
    expect([ok.ids.length, ok.height]).toEqual([2, 99]);
    expect(() => walked([[NIL_UUID, 100]])).toThrow();
    expect(walked([]).height).toBe(0);
  });

  test("refusals carry their codes", () => {
    expect(treeBusy().status()).toBe(503);
    expect(tooDeep().body().error.code).toBe("docs_tree_too_deep");
  });
});
