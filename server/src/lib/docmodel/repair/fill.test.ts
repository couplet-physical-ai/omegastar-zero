import { describe, expect, test } from "bun:test";
import { schema } from "../schema.ts";
import { MAX_DEPTH } from "../validate.ts";
import { fillableAt } from "./fill.ts";

describe("repair::fill::tests", () => {
  test("nothing_needing_content_is_created_at_the_limit", () => {
    const s = schema();
    const idx = (n: string): number => s.node(n)?.[0] ?? Number.MAX_SAFE_INTEGER;
    expect(fillableAt(idx("paragraph"), MAX_DEPTH)).toBe(true);
    expect(fillableAt(idx("blockquote"), MAX_DEPTH)).toBe(false);
    expect(fillableAt(idx("blockquote"), MAX_DEPTH - 1)).toBe(true);
    expect(fillableAt(idx("columns"), MAX_DEPTH - 1)).toBe(false);
    expect(fillableAt(idx("columns"), MAX_DEPTH - 2)).toBe(true);
    expect(fillableAt(idx("paragraph"), MAX_DEPTH + 1)).toBe(false);
  });
});
