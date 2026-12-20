import { describe, expect, test } from "bun:test";
import { type CowStr, type InlineStr, decodeUtf8, sliceUtf8, utf8Bytes } from "./strings.ts";

describe("strings", () => {
  test("inlinestr_ascii", () => {
    const s: InlineStr = "a";
    expect(s).toBe("a");
  });

  test("inlinestr_unicode", () => {
    const s: InlineStr = "🍔";
    expect(s).toBe("🍔");
  });

  test("cowstr_char_to_string", () => {
    const c = "藏";
    const smort: CowStr = c;
    const owned: string = smort.toString();
    const expected = "藏";
    expect(owned).toBe(expected);
  });

  test("cow_str_to_string", () => {
    const cowStr: CowStr = "some text";
    expect(String(cowStr)).toBe("some text");
  });

  test("utf8 slicing uses byte offsets", () => {
    const text = "aé😀b";
    const bytes = utf8Bytes(text);
    expect(bytes.length).toBe(8);
    expect(sliceUtf8(text, bytes, 1, 3)).toBe("é");
    expect(sliceUtf8(text, bytes, 3, 7)).toBe("😀");
    expect(decodeUtf8(bytes, 7)).toBe("b");
    const ascii = "hello";
    expect(sliceUtf8(ascii, utf8Bytes(ascii), 1, 4)).toBe("ell");
  });
});
