import { describe, expect, it } from "vitest";

import { DEFAULT_OPTIONS, MAX_LENGTH, MIN_LENGTH, generatePassword, randomBelow } from "./generator";

describe("generatePassword", () => {
  it("uses every chosen set and nothing else", () => {
    for (let run = 0; run < 50; run += 1) {
      const password = generatePassword({ length: 12, lower: false, upper: true, digits: true, symbols: false });
      expect(password).toHaveLength(12);
      expect(password).toMatch(/^[A-Z2-9]+$/);
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/[2-9]/);
    }
  });

  it("includes symbols and lowercase with the defaults", () => {
    const password = generatePassword(DEFAULT_OPTIONS);
    expect(password).toHaveLength(20);
    expect(password).toMatch(/[a-z]/);
    expect(password).toMatch(/[!@#$%^&*\-_=+?]/);
  });

  it("clamps the length and falls back to lowercase", () => {
    const none = { lower: false, upper: false, digits: false, symbols: false };
    expect(generatePassword({ ...none, length: 3 })).toMatch(new RegExp(`^[a-z]{${MIN_LENGTH}}$`));
    expect(generatePassword({ ...DEFAULT_OPTIONS, length: 1000 })).toHaveLength(MAX_LENGTH);
  });

  it("does not repeat itself", () => {
    const seen = new Set(Array.from({ length: 200 }, () => generatePassword()));
    expect(seen.size).toBe(200);
  });
});

describe("randomBelow", () => {
  it("rejects samples that would bias the result", () => {
    const samples = [2 ** 32 - 1, 2 ** 32 - 2, 7];
    const fake = (out: Uint32Array<ArrayBuffer>) => {
      out[0] = samples.shift() ?? 0;
      return out;
    };
    expect(randomBelow(10, fake)).toBe(7);
    expect(samples).toHaveLength(0);
  });
});
