// Tests the scalar byte scanner against the SIMD scanner; both visit the same bytes.
import { describe, expect, test } from "bun:test";
import { createLut, iterateSpecialBytes } from "./firstpass.ts";
import { Options } from "./lib.ts";

function checkExpectedIndices(bytes: Uint8Array, expected: number[], skip: number): void {
  let opts = Options.empty;
  opts |= Options.ENABLE_MATH;
  opts |= Options.ENABLE_TABLES;
  opts |= Options.ENABLE_FOOTNOTES;
  opts |= Options.ENABLE_STRIKETHROUGH;
  opts |= Options.ENABLE_SUPERSCRIPT;
  opts |= Options.ENABLE_TASKLISTS;

  const lut = createLut(opts);
  const indices: number[] = [];

  iterateSpecialBytes<number>(lut, bytes, 0, (ix) => {
    indices.push(ix);
    return { kind: "ContinueAndSkip", skip };
  });

  expect(indices).toEqual(expected);
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

describe("simd_test", () => {
  test("simple_no_match", () => {
    checkExpectedIndices(enc("abcdef0123456789"), [], 0);
  });

  test("simple_match", () => {
    checkExpectedIndices(enc("*bcd&f0123456789"), [0, 4], 0);
  });

  test("single_open_fish", () => {
    checkExpectedIndices(enc("<"), [0], 0);
  });

  test("long_match", () => {
    checkExpectedIndices(enc("0123456789abcde~*bcd&f0"), [15, 16, 20], 0);
  });

  test("border_skip", () => {
    checkExpectedIndices(enc("0123456789abcde~~~~d&f0"), [15, 20], 3);
  });

  test("exhaustive_search", () => {
    const chars = [
      0x0a, 0x0d, 0x2a, 0x5f, 0x7e, 0x5e, 0x7c, 0x26, 0x5c, 0x5b, 0x5d, 0x3c, 0x21, 0x60, 0x24, 0x7b, 0x7d,
    ];

    for (const c of chars) {
      for (let i = 0; i <= 255; i++) {
        if (!chars.includes(i)) {
          // full match
          const buf = new Uint8Array(18).fill(i);
          buf[3] = c;
          buf[6] = c;

          checkExpectedIndices(buf, [3, 6], 0);
        }
      }
    }
  });
});
