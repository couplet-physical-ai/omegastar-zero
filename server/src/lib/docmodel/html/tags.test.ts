import { describe, expect, test } from "bun:test";
import * as tags from "./tags.ts";

describe("tags", () => {
  test("kebab", () => {
    expect(tags.kebab("textAlign")).toBe("text-align");
    expect(tags.kebab("blockId")).toBe("block-id");
    expect(tags.kebab("x")).toBe("x");
    expect(tags.kebab("ÄbC")).toBe("Äb-c");
  });

  test("tables", () => {
    expect(tags.isVoid("br") && tags.isVoid("img") && !tags.isVoid("p")).toBe(true);
    expect(tags.isIgnoredVoid("meta") && !tags.isIgnoredVoid("br")).toBe(true);
    expect(tags.isDropped("svg") && tags.isDropped("math") && tags.isDropped("template")).toBe(true);
    // The raw-text elements the reader drops with their text; `xmp` and `plaintext` are read as code.
    expect(tags.isDropped("script") && tags.isDropped("textarea") && tags.isDropped("title")).toBe(true);
    expect(tags.isDropped("xmp") || tags.isDropped("plaintext") || tags.isDropped("div")).toBe(false);
  });
});
