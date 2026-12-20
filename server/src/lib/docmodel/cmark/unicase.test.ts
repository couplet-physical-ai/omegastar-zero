// Tests of the `unicase` 2.10.0 port: the crate's own tests of `UniCase` equality and `Unicode` folding.
import { describe, expect, test } from "bun:test";
import { eq, lookup, toFoldedCase, uniCaseKey } from "./unicase.ts";

/** `Unicode(a) == Unicode(b)`. */
function unicodeEq(a: string, b: string): boolean {
  return toFoldedCase(a) === toFoldedCase(b);
}

describe("unicase", () => {
  test("test_eq_ascii", () => {
    const [a, b, c, d] = ["foobar", "FOOBAR", "FoObAr", "foobar"];
    for (const x of [a, b, c, d]) for (const y of [a, b, c, d]) expect(eq(x, y)).toBe(true);
    // equal values hash equally: the map key is the same
    expect(uniCaseKey(a)).toBe(uniCaseKey(b));
    expect(uniCaseKey(a)).toBe(uniCaseKey(c));
    expect(uniCaseKey(a)).toBe(uniCaseKey(d));
  });

  test("test_eq_unicode", () => {
    const a = "στιγμας";
    const b = "στιγμασ";
    expect(eq(a, b)).toBe(true);
    expect(eq(b, a)).toBe(true);
    expect(uniCaseKey(a)).toBe(uniCaseKey(b));
  });

  test("test_eq_unicode_left_is_substring", () => {
    // https://github.com/seanmonstar/unicase/issues/38
    expect(unicodeEq("foo", "foobar")).toBe(false);
    expect(unicodeEq("foobar", "foo")).toBe(false);
  });

  test("test_ascii_folding", () => {
    expect(unicodeEq("foo bar", "FoO BAR")).toBe(true);
  });

  test("test_simple_case_folding", () => {
    expect(unicodeEq("στιγμας", "στιγμασ")).toBe(true);
  });

  test("test_full_case_folding", () => {
    expect(unicodeEq("ﬂour", "flour")).toBe(true);
    expect(unicodeEq("Maße", "MASSE")).toBe(true);
    expect(unicodeEq("ᾲ στο διάολο", "ὰι στο διάολο")).toBe(true);
  });

  test("test_three_char_case_folding", () => {
    // Characters whose full case folding is three characters.
    expect(unicodeEq("ﬃ", "ffi")).toBe(true);
    expect(unicodeEq("ﬄ", "FFL")).toBe(true);
    expect(unicodeEq("ΐ", "ι\u{308}\u{301}")).toBe(true);
    expect(unicodeEq("ᾷ", "α\u{342}ι")).toBe(true);
    expect(toFoldedCase("ﬃ")).toBe("ffi");
  });

  test("test_to_folded_case", () => {
    expect(toFoldedCase("Maße")).toBe("masse");
  });

  test("mixed ascii and unicode keys agree (KELVIN SIGN folds to k)", () => {
    expect(eq("\u212a", "k")).toBe(true);
    expect(eq("\u212a", "K")).toBe(true);
    expect(eq("ſ", "S")).toBe(true);
  });

  test("unicase-2.10.0 map.rs answers where toLowerCase().toUpperCase() differs", () => {
    // U+0131 has no case folding, so dotless i matches neither I nor i.
    expect(eq("\u{131}", "I")).toBe(false);
    expect(eq("\u{131}", "i")).toBe(false);
    expect(toFoldedCase("\u{131}")).toBe("\u{131}");
    // map.rs folds U+1DF95 to ss, U+A7DD to U+0277 and U+AB6C to U+AB4B.
    expect(eq("\u{1DF95}", "SS")).toBe(true);
    expect(eq("\u{1DF95}", "\u{DF}")).toBe(true);
    expect(toFoldedCase("\u{1DF95}")).toBe("ss");
    expect(eq("\u{A7DD}", "\u{277}")).toBe(true);
    expect(eq("\u{AB6C}", "\u{AB4B}")).toBe(true);
    expect(lookup(0xa7dd)).toBe("\u{277}");
  });
});
