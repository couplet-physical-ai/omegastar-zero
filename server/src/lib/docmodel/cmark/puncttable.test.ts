// pulldown-cmark 0.13.6 (MIT), ported: the `#[cfg(test)] mod tests` of puncttable.rs.
import { describe, expect, test } from "bun:test";
import { isAsciiPunctuation, isPunctuation } from "./puncttable.ts";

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
});
