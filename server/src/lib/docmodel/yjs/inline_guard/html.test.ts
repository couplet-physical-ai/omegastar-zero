// The real `span.os-unknown` elements of an HTML body (the reader's parse5 tree) against outputs of the Rust crate's
// html5ever 0.39 tokenizer on the same inputs.
import { describe, expect, test } from "bun:test";
import { cmpStr } from "../../json.ts";
import { tags } from "./html.ts";

interface Expected {
  html: string;
  per_id: Record<string, number>;
  ids: string[];
}

// HTML5 breakout rules let a `<span>` inside `<svg>` or `<math>` end the foreign-content element.
// The reader and this count therefore see the span in `<svg><span class=os-unknown>`.
// html5ever's tokenizer view keeps it inside svg and does not count it.
const CASES: Expected[] = [{"html": "", "per_id": {}, "ids": []}, {"html": "<p data-block-id=\"para0001\">Hello <span class=\"os-unknown\">Content this version cannot show</span> world</p>", "per_id": {"para0001": 1}, "ids": ["para0001"]}, {"html": "<span class=os-unknown></span>", "per_id": {"": 1}, "ids": []}, {"html": "<div data-block-id=a><p data-block-id=b><span class='x os-unknown'>z</span></p><span class=\"os-unknown\"></span></div><span class=os-unknown>", "per_id": {"": 1, "a": 1, "b": 1}, "ids": ["a", "b"]}, {"html": "<SPAN CLASS=\"OS-UNKNOWN\">x</SPAN><span class=\"os-unknownx\">", "per_id": {}, "ids": []}, {"html": "<span class=\"os-unknown\" class=\"x\"><span class=\"x\" class=\"os-unknown\">", "per_id": {"": 1}, "ids": []}, {"html": "<p data-block-id=one data-block-id=two><span class=os-unknown></span></p>", "per_id": {"one": 1}, "ids": ["one"]}, {"html": "<pre data-block-id=c1><span class=os-unknown></span></pre><span class=os-unknown></span>", "per_id": {"": 1}, "ids": ["c1"]}, {"html": "<code><span class=os-unknown></span></code><svg><span class=os-unknown></span></svg>", "per_id": {"": 1}, "ids": []}, {"html": "<script><span class=os-unknown></script><span class=os-unknown>", "per_id": {"": 1}, "ids": []}, {"html": "<script/><span class=os-unknown></script><span class=os-unknown>", "per_id": {"": 1}, "ids": []}, {"html": "<textarea><span class=os-unknown></textarea ><span class=os-unknown>", "per_id": {"": 1}, "ids": []}, {"html": "<title><p data-block-id=t1></title><span class=os-unknown>", "per_id": {"": 1}, "ids": []}, {"html": "<style></style ><xmp><span class=os-unknown></xmp><span class=os-unknown>", "per_id": {"": 1}, "ids": []}, {"html": "<script><!--<script></script><span class=os-unknown></script><span class=os-unknown>", "per_id": {"": 1}, "ids": []}, {"html": "<noscript><span class=os-unknown></noscript><iframe></iframe><span class=os-unknown>", "per_id": {"": 1}, "ids": []}, {"html": "<plaintext><span class=os-unknown></plaintext><span class=os-unknown>", "per_id": {}, "ids": []}, {"html": "<!-- <span class=os-unknown> --><span class=os-unknown>", "per_id": {"": 1}, "ids": []}, {"html": "<!--><span class=os-unknown><!---><span class=os-unknown>", "per_id": {"": 2}, "ids": []}, {"html": "<![CDATA[<span class=os-unknown>]]><span class=os-unknown>", "per_id": {"": 1}, "ids": []}, {"html": "<?php <span class=os-unknown> ?><span class=os-unknown>", "per_id": {"": 1}, "ids": []}, {"html": "<p data-block-id=\"a&amp;b\"><span class=os-unknown></span></p>", "per_id": {"a&b": 1}, "ids": ["a&b"]}, {"html": "<p data-block-id=\"&#x41;&#66;&notin;&not\"><span class=os-unknown></span></p>", "per_id": {"AB\u2209\u00ac": 1}, "ids": ["AB\u2209\u00ac"]}, {"html": "<p data-block-id=&ampx data-x=&amp=><span class=os-unknown></span></p>", "per_id": {"&ampx": 1}, "ids": ["&ampx"]}, {"html": "<p data-block-id=\"a\r\nb\rc\"><span class=os-unknown></span></p>", "per_id": {"a\nb\nc": 1}, "ids": ["a\nb\nc"]}, {"html": "<p data-block-id=\"a\u0000b\"><span\u0000 class=os-unknown></span><span class=os-unknown></span></p>", "per_id": {"a\ufffdb": 1}, "ids": ["a\ufffdb"]}, {"html": "<p data-block-id=a><br><img><span class=os-unknown/><span class=os-unknown></p></p><span class=os-unknown>", "per_id": {"": 1, "a": 1}, "ids": ["a"]}, {"html": "<li data-block-id=outer><p data-block-id=inner></li><span class=os-unknown>", "per_id": {"": 1}, "ids": ["inner", "outer"]}, {"html": "<p data-block-id=a><span class=os-unknown", "per_id": {}, "ids": ["a"]}, {"html": "<span class=\"os-unknown\ttab\nnl\fff\rcr\u000bvt\">", "per_id": {"": 1}, "ids": []}, {"html": "<span class=\"os-unknown\u000b\">", "per_id": {}, "ids": []}, {"html": "\ufeff<span class=os-unknown>", "per_id": {"": 1}, "ids": []}];

function sorted(m: ReadonlyMap<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of [...m.keys()].toSorted(cmpStr)) out[k] = m.get(k) as number;
  return out;
}

describe("tags", () => {
  test("per block id and ids equal html5ever's", () => {
    for (const c of CASES) {
      const m = tags(c.html);
      expect({ html: c.html, per_id: sorted(m.perId), ids: [...m.ids].toSorted(cmpStr) }).toEqual(c);
      expect(m.failed).toBe(false);
    }
  });

  test("the input is read up to 64 MiB, cut at a character boundary", () => {
    const limit = 64 << 20;
    const head = "<p data-block-id=a>";
    const tag = "<span class=os-unknown>";
    const fits = head + "x".repeat(limit - head.length - tag.length) + tag;
    expect(sorted(tags(fits).perId)).toEqual({ a: 1 });
    const over = head + "x".repeat(limit - head.length - tag.length - 1) + "\u00e9" + tag;
    expect(sorted(tags(over).perId)).toEqual({});
    // Two 64 MiB parses: no time limit of their own (Rust has none).
  }, 600_000);
});
