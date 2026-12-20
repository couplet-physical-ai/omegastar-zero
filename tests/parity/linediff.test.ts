import { describe, expect, test } from "bun:test";

import { unifiedDiff } from "./lib/linediff.ts";

const labels = { golden: "golden", actual: "actual" };

describe("line diff", () => {
  test("equal texts have no diff", () => {
    expect(unifiedDiff("a\nb\n", "a\nb\n", labels)).toBe("");
  });

  test("unified output: headers, hunk ranges, context", () => {
    const golden = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"].join("\n") + "\n";
    const actual = golden.replace("two", "TWO").replace("nine\n", "");
    expect(unifiedDiff(golden, actual, labels)).toBe(
      [
        "--- golden",
        "+++ actual",
        "@@ -1,10 +1,9 @@",
        " one",
        "-two",
        "+TWO",
        " three",
        " four",
        " five",
        " six",
        " seven",
        " eight",
        "-nine",
        " ten",
      ].join("\n"),
    );
    const far = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n");
    const out = unifiedDiff(far, far.replace("l1\n", "L1\n").replace("l18", "L18"), labels);
    expect(out.split("\n").filter((l) => l.startsWith("@@"))).toEqual(["@@ -1,5 +1,5 @@", "@@ -16,5 +16,5 @@"]);
  });

  test("a missing trailing newline gets the standard marker", () => {
    expect(unifiedDiff("a\n", "a", labels)).toBe(["--- golden", "+++ actual", "@@ -1,1 +1,1 @@", "-a", "+a", "\\ No newline at end of file"].join("\n"));
    expect(unifiedDiff("a\nb\n", "a\nc", labels)).toEndWith("+c\n\\ No newline at end of file");
    // Both sides without a final newline: each side gets its marker.
    expect(unifiedDiff("a", "b", labels)).toBe(["--- golden", "+++ actual", "@@ -1,1 +1,1 @@", "-a", "\\ No newline at end of file", "+b", "\\ No newline at end of file"].join("\n"));
    expect(unifiedDiff("", "x\n", labels)).toBe(["--- golden", "+++ actual", "@@ -0,0 +1,1 @@", "+x"].join("\n"));
  });

  test("context size is honoured", () => {
    const text = "a\nb\nc\nd\ne\n";
    expect(unifiedDiff(text, text.replace("c", "C"), labels, 1)).toBe(["--- golden", "+++ actual", "@@ -2,3 +2,3 @@", " b", "-c", "+C", " d"].join("\n"));
  });
});
