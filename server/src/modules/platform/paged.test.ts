import { describe, expect, test } from "bun:test";

import { pagedAll, pagedFrom } from "./paged.ts";

describe("paged", () => {
  test("all has every item and no next page", () => {
    expect(JSON.stringify(pagedAll([1, 2]))).toBe('{"items":[1,2],"next_cursor":null}');
  });

  test("from a page keeps items and cursor", () => {
    expect(pagedFrom({ items: ["a"], next_cursor: "abc" })).toEqual({ items: ["a"], next_cursor: "abc" });
  });
});
