import { describe, expect, test } from "bun:test";

import { fuzzy, positive, snippet, titleRanges, unmark } from "./highlight.ts";
import { In } from "./index.ts";

describe("highlight", () => {
  test("sentinels become character ranges", () => {
    expect(unmark("a\u{E000}bé\u{E001}c\u{E000}d\u{E001}")).toEqual([
      "abécd",
      [
        [1, 3],
        [4, 5],
      ],
    ]);
    expect(unmark("\u{E000}\u{E001}x\u{E001}")).toEqual(["x", []]);
    expect(titleRanges("\u{E000}Plan\u{E001}s", "Plans")).toEqual([[0, 4]]);
    expect(titleRanges("\u{E000}Plan\u{E001}", "Plans")).toEqual([]);
    expect(snippet("no match")).toBeNull();
    expect(snippet("a \u{E000}b\u{E001}")).toEqual({ text: "a b", highlights: [[2, 3]] });
    // Characters outside the BMP count once, as Rust `chars()` does (not as two UTF-16 units).
    expect(unmark("😀\u{E000}ab\u{E001}")).toEqual(["😀ab", [[1, 3]]]);
  });

  test("negated terms are not highlighted", () => {
    expect(positive("plan -draft road")).toBe("plan  road");
    expect(positive('plan -"old draft" road')).toBe("plan  road");
    expect(positive('"a -b" c')).toBe('"a -b" c');
    expect(positive("well-known - x")).toBe("well-known - x");
    expect(positive("-")).toBe("-");
    expect(positive('"a b" -c d')).toBe('"a b"  d');
  });

  test("only plain queries of three characters match typos", () => {
    expect(fuzzy("pla", In.All)).toBe("pla");
    expect(fuzzy("plan", In.Title)).toBe("plan");
    expect(fuzzy("pl", In.All)).toBeNull();
    expect(fuzzy("plan", In.Body)).toBeNull();
    expect(fuzzy('"plan"', In.All)).toBeNull();
    expect(fuzzy("plan -x", In.All)).toBeNull();
    expect(fuzzy("pré", In.All)).toBe("pré");
  });
});
