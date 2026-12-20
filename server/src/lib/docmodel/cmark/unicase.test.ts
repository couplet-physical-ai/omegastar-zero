// Tests of the link-label folding that stands in for the `unicase` crate: the crate's own tests of `UniCase`
// equality and `Unicode` folding, run on the folded key.
import { describe, expect, test } from "bun:test";
import { eq, uniCaseKey } from "./unicase.ts";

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
    expect(eq("foo", "foobar")).toBe(false);
    expect(eq("foobar", "foo")).toBe(false);
  });

  test("test_ascii_folding", () => {
    expect(eq("foo bar", "FoO BAR")).toBe(true);
  });

  test("test_simple_case_folding", () => {
    expect(eq("στιγμας", "στιγμασ")).toBe(true);
  });

  test("test_full_case_folding", () => {
    expect(eq("ﬂour", "flour")).toBe(true);
    expect(eq("Maße", "MASSE")).toBe(true);
    expect(eq("ᾲ στο διάολο", "ὰι στο διάολο")).toBe(true);
  });

  test("test_three_char_case_folding", () => {
    // Characters whose full case folding is three characters.
    expect(eq("ﬃ", "ffi")).toBe(true);
    expect(eq("ﬄ", "FFL")).toBe(true);
    expect(eq("ΐ", "ι\u{308}\u{301}")).toBe(true);
    expect(eq("ᾷ", "α\u{342}ι")).toBe(true);
    // release notes: link-label folding (the key is the runtime's case mapping, not unicase's folded string)
    expect(uniCaseKey("ﬃ")).toBe(uniCaseKey("ffi"));
  });

  test("test_to_folded_case", () => {
    // release notes: link-label folding (the key is the runtime's case mapping, not unicase's folded string)
    expect(uniCaseKey("Maße")).toBe(uniCaseKey("masse"));
  });

  test("mixed ascii and unicode keys agree (KELVIN SIGN folds to k)", () => {
    expect(eq("\u212a", "k")).toBe(true);
    expect(eq("\u212a", "K")).toBe(true);
    expect(eq("ſ", "S")).toBe(true);
  });
});
