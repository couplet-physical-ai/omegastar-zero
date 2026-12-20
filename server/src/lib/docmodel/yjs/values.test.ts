import { describe, expect, test } from "bun:test";
import { markName } from "./values.ts";

describe("yjs::values", () => {
  test("hashed_mark_keys_map_back", () => {
    expect(markName("comment--AbCd12+/")).toBe("comment");
    expect(markName("bold")).toBe("bold");
    expect(markName("--abcdefgh")).toBe("--abcdefgh");
  });
});
