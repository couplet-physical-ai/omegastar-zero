// The refusal's code, `Display`, hint and serde shape against outputs of the Rust crate.
import { describe, expect, test } from "bun:test";
import { UnreadBlock, UnreadInline, dedup } from "./error.ts";

interface Expected {
  blocks: { block_id: string; placeholders: string[]; ambiguous: boolean }[];
  display: string;
  hint: string;
}

const EXPECTED: Expected[] = [{"blocks": [], "display": "the write would lose track of content this version cannot show: ", "hint": ", or use block ops on  (`replace_text`, or `delete` of the whole block)"}, {"blocks": [{"block_id": "p1", "placeholders": ["<!-- os-unknown -->"], "ambiguous": false}], "display": "the write would lose track of content this version cannot show: block `p1` (removed: <!-- os-unknown -->)", "hint": "keep the placeholder (`<!-- os-unknown -->`) where the content should stay, or use block ops on p1 (`replace_text`, or `delete` of the whole block)"}, {"blocks": [{"block_id": "p1", "placeholders": [], "ambiguous": true}], "display": "the write would lose track of content this version cannot show: block `p1` (edited right next to content this version cannot show)", "hint": "send markdown or HTML with `<!-- os-unknown -->` where the content should stay, or use block ops on p1 (`replace_text`, or `delete` of the whole block)"}, {"blocks": [{"block_id": "p1", "placeholders": ["@Ana", "span.os-unknown"], "ambiguous": true}, {"block_id": "p2", "placeholders": ["@Ana"], "ambiguous": false}], "display": "the write would lose track of content this version cannot show: block `p1` (removed: @Ana, span.os-unknown; edited right next to content this version cannot show); block `p2` (removed: @Ana)", "hint": "keep the placeholder (`@Ana` / `span.os-unknown`) where the content should stay; send markdown or HTML with `<!-- os-unknown -->` where the content should stay, or use block ops on p1, p2 (`replace_text`, or `delete` of the whole block)"}, {"blocks": [{"block_id": "", "placeholders": [], "ambiguous": false}], "display": "the write would lose track of content this version cannot show: block `` ()", "hint": ", or use block ops on  (`replace_text`, or `delete` of the whole block)"}];

function refusal(e: Expected): UnreadInline {
  return new UnreadInline(e.blocks.map((b) => new UnreadBlock(b.block_id, [...b.placeholders], b.ambiguous)));
}

describe("UnreadInline", () => {
  test("display, hint and json equal the Rust crate's", () => {
    for (const e of EXPECTED) {
      const err = refusal(e);
      expect(err.toString()).toBe(e.display);
      expect(err.message).toBe(e.display);
      expect(err.hint()).toBe(e.hint);
      expect(JSON.parse(JSON.stringify(err))).toEqual({ blocks: e.blocks });
      expect(err.code()).toBe("unread_content");
      expect(err.blockIds()).toEqual(e.blocks.map((b) => b.block_id));
      expect(err).toBeInstanceOf(Error);
    }
  });

  test("eq and clone", () => {
    const a = refusal(EXPECTED[3] as Expected);
    const b = a.clone();
    expect(a.eq(b)).toBe(true);
    (b.blocks[0] as UnreadBlock).ambiguous = false;
    expect(a.eq(b)).toBe(false);
    expect(a.eq(refusal(EXPECTED[1] as Expected))).toBe(false);
  });

  test("dedup keeps first occurrences in order", () => {
    expect(dedup(["b", "a", "b", "c", "a"])).toEqual(["b", "a", "c"]);
    expect(dedup([])).toEqual([]);
  });
});
