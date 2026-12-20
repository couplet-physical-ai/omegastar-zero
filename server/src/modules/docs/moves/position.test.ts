import { describe, expect, test } from "bun:test";

import { generateKeyBetween } from "fractional-indexing";

import { OmzError } from "../../../core/index.ts";
import { between, isValid, manyAfter } from "./position.ts";

const SMALLEST_INT = "A00000000000000000000000000";

function b(a: string | null, z: string | null): string {
  return between(a, z);
}

describe("position", () => {
  test("the known keys of fractional indexing", () => {
    expect(b(null, null)).toBe("a0");
    expect(b(null, "a0")).toBe("Zz");
    expect(b("a0", null)).toBe("a1");
    expect(b("a0", "a1")).toBe("a0V");
    expect(b("a1", "a2")).toBe("a1V");
    expect(b("a0V", "a1")).toBe("a0l");
    expect(b("Zz", "a0")).toBe("ZzV");
    expect(b("Zz", "a01")).toBe("a0");
    expect(b(null, "a0V")).toBe("a0");
    expect(b(null, "b999")).toBe("b99");
    expect(b("az", null)).toBe("b00");
    expect(b("bzz", null)).toBe("c000");
    expect(b("a0", "a0V")).toBe("a0G");
    expect(b("a0", "a0G")).toBe("a08");
    expect(b("b125", "b129")).toBe("b127");
    expect(b("a0", "a1V")).toBe("a1");
    expect(b("Zz", "a01")).toBe("a0");
    expect(b(null, "a0V")).toBe("a0");
    expect(b(null, "Zy")).toBe("Zx");
    expect(b(null, "Y00")).toBe("Xzzz");
    expect(b("Xzzz", null)).toBe("Y00");
    expect(b("zzzzzzzzzzzzzzzzzzzzzzzzzzz", null)).toBe("zzzzzzzzzzzzzzzzzzzzzzzzzzzV");
    expect(b(null, "A000000000000000000000000001")).toBe("A000000000000000000000000000V");
  });

  test("bad and unordered keys are refused", () => {
    const cases: [string | null, string | null][] = [
      ["a0", "a0"],
      ["a1", "a0"],
      ["0", null],
      ["a00", null],
      [null, "A00000000000000000000000000"],
      ["a!", null],
      ["b0", null],
      ["a0", "a00"],
    ];
    for (const [a, z] of cases) {
      expect(() => between(a, z), `${a} ${z}`).toThrow();
    }
    expect(isValid("a0")).toBe(true);
    expect(isValid("a0V")).toBe(true);
    expect(isValid("a0V0")).toBe(false);
    expect(isValid("")).toBe(false);
  });

  test("many keys rise and stay inside", () => {
    const keys = manyAfter("a0", "a1", 30);
    expect(keys.length).toBe(30);
    const all = ["a0", ...keys, "a1"];
    for (let i = 1; i < all.length; i += 1) {
      expect((all[i - 1] ?? "") < (all[i] ?? "")).toBe(true);
    }
    const open = manyAfter(null, null, 70);
    for (let i = 1; i < open.length; i += 1) {
      expect((open[i - 1] ?? "") < (open[i] ?? "")).toBe(true);
    }
    expect(open[0]).toBe("a0");
    expect(open[62]).toBe("b00");
    expect(manyAfter(null, null, 0).length).toBe(0);
  });

  test("keys that share a prefix or a first digit split after it", () => {
    expect(b("a011", "a012")).toBe("a011V");
    expect(b("a05", "a061")).toBe("a06");
  });

  test("the inner steps refuse what between never hands them", () => {
    // The inner steps, midpoint and decrement, live in the library.
    // The glue and the library both refuse a fraction with a trailing zero and the smallest integer.
    expect(() => between("a010", null)).toThrow();
    expect(() => between(null, "a010")).toThrow();
    expect(() => between(null, SMALLEST_INT)).toThrow();
    expect(() => generateKeyBetween("a010", null)).toThrow();
    expect(() => generateKeyBetween(null, "a010")).toThrow();
    expect(() => generateKeyBetween(null, SMALLEST_INT)).toThrow();
  });

  test("every refusal is a 400 docs_position_invalid", () => {
    const cases: [string | null, string | null, string][] = [
      ["a1", "a0", "order key: positions out of order"],
      ["a0", "a0", "order key: positions out of order"],
      ["a!", null, "order key: invalid position `a!`"],
      [null, "a0\u00e9", "order key: invalid position `a0\u00e9`"],
      ["a00", null, "order key: invalid position `a00`"],
      [null, SMALLEST_INT, `order key: invalid position \`${SMALLEST_INT}\``],
    ];
    for (const [a, z, message] of cases) {
      let thrown: unknown = null;
      try {
        between(a, z);
      } catch (e) {
        thrown = e;
      }
      expect(thrown, `${a} ${z}`).toBeInstanceOf(OmzError);
      const err = thrown as OmzError;
      expect(err.status()).toBe(400);
      expect(err.body().error.code).toBe("docs_position_invalid");
      expect(err.body().error.message).toBe(message);
    }
    // The library alone would swap out-of-order bounds and read junk digits.
    expect(generateKeyBetween("a1", "a0")).toBe("a0V");
    expect(generateKeyBetween("a!", null)).toBe("a1");
  });
});
