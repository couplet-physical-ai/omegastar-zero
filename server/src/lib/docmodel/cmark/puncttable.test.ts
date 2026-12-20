// pulldown-cmark 0.13.6 (MIT), ported: the `#[cfg(test)] mod tests` of puncttable.rs.
import { describe, expect, test } from "bun:test";
import { isAsciiPunctuation, isPunctuation, isPunctuationCp } from "./puncttable.ts";

describe("puncttable", () => {
  test("test_ascii", () => {
    expect(isAsciiPunctuation("!".charCodeAt(0))).toBe(true);
    expect(isAsciiPunctuation("@".charCodeAt(0))).toBe(true);
    expect(isAsciiPunctuation("~".charCodeAt(0))).toBe(true);
    expect(isAsciiPunctuation(" ".charCodeAt(0))).toBe(false);
    expect(isAsciiPunctuation("0".charCodeAt(0))).toBe(false);
    expect(isAsciiPunctuation("A".charCodeAt(0))).toBe(false);
    expect(isAsciiPunctuation(0xa1)).toBe(false);
  });

  test("test_unicode", () => {
    expect(isPunctuation("~")).toBe(true);
    expect(isPunctuation(" ")).toBe(false);

    expect(isPunctuation("\u{00A1}")).toBe(true);
    expect(isPunctuation("\u{060C}")).toBe(true);
    expect(isPunctuation("\u{FF65}")).toBe(true);
    expect(isPunctuation("\u{1BC9F}")).toBe(true);
    expect(isPunctuation("\u{1BCA0}")).toBe(false);
  });

  test("0.13.6 table answers where Unicode 16/17 property escapes differ", () => {
    // The table predates these symbols, so pulldown-cmark does not count them as punctuation for flanking.
    for (const cp of [0x1b4e, 0x1b4f, 0x20c1, 0x2427, 0x2b96, 0x31e4, 0x1fbfa]) {
      expect(isPunctuationCp(cp)).toBe(false);
      expect(isPunctuation(String.fromCodePoint(cp))).toBe(false);
    }
    // Code points above U+1FBCA are never punctuation.
    expect(isPunctuationCp(0x1fbcb)).toBe(false);
    expect(isPunctuationCp(0x1fbca)).toBe(true);
    expect(isPunctuationCp(0x20c0)).toBe(true);
  });
});
