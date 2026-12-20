import { describe, expect, test } from "bun:test";

import { OmzError } from "../../../../core/index.ts";
import { MAX_LABELS, normalize, normalizeAll } from "./index.ts";

function code(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof OmzError) return error.body().error.code;
    throw error;
  }
  throw new Error("expected an error");
}

describe("labels", () => {
  test("labels are trimmed lowered and checked", () => {
    expect(normalize("  Release-Notes ")).toBe("release-notes");
    expect(normalize("é".repeat(64))).toBe("é".repeat(64));
    for (const bad of ["", "  ", "a b", "a,b", "a\u0007", "a".repeat(65)]) {
      expect(code(() => normalize(bad))).toBe("docs_label_invalid");
    }
  });

  test("lists are sorted deduplicated and capped", () => {
    expect(normalizeAll(["b", "A", "a", "c"])).toEqual(["a", "b", "c"]);
    const many = Array.from({ length: MAX_LABELS + 1 }, (_, n) => `l${n}`);
    expect(() => normalizeAll(many)).toThrow();
    expect(normalizeAll(many.slice(1)).length).toBe(MAX_LABELS);
    const dupes = Array.from({ length: MAX_LABELS + 1 }, () => "same");
    expect(normalizeAll(dupes)).toEqual(["same"]);
  });
});
