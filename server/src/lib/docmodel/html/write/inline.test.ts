import { describe, expect, test } from "bun:test";
import type { Json } from "../../json.ts";
import { Doc, nodeFromJson } from "../../model.ts";
import { validate } from "../../validate.ts";
import { HtmlOpts, fromHtml, toHtml } from "../mod.ts";

const LINK: Json = { type: "link", attrs: { href: "https://example.com/x" } };

/** A paragraph whose link mark spans text, an entity chip and a page chip; `marks` on every node. */
function page(marks: Json[]): Json {
  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        attrs: { blockId: "pppppppp01" },
        content: [
          { type: "text", text: "before ", marks },
          { type: "entityLink", attrs: { kind: "procurement.order", id: "PO-1", label: "PO 1" }, marks },
          { type: "text", text: " mid ", marks },
          { type: "pageLink", attrs: { pageId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b" }, marks },
          { type: "text", text: " after", marks },
        ],
      },
    ],
  };
}

/** The text between every `<a …>` and the `</a>` that closes it never opens another `<a`. */
function nestedAnchor(html: string): boolean {
  let depth = 0;
  for (const m of html.matchAll(/<a\b|<\/a>/g)) {
    depth += m[0] === "</a>" ? -1 : 1;
    if (depth > 1) return true;
  }
  return false;
}

describe("inline", () => {
  // A linked page or entity chip does not nest an anchor in the HTML output.
  test("a linked chip is written without its own anchor and reads back unchanged", () => {
    const doc = validate(page([LINK]));
    const html = toHtml(doc, HtmlOpts.default());
    expect(nestedAnchor(html)).toBe(false);
    expect(html).toContain(
      '<span class="os-entitylink" data-kind="procurement.order" data-id="PO-1" data-label="PO 1"><span class="os-pagelink-icon" aria-hidden="true"></span><span class="os-pagelink-title">PO 1</span></span>',
    );
    expect(fromHtml(html).toJson()).toEqual(doc.toJson());
  });

  test("an unlinked chip keeps its anchor", () => {
    const doc = validate(page([{ type: "bold" }]));
    const html = toHtml(doc, HtmlOpts.default());
    expect(html).toContain('<a href="#e-procurement.order-PO-1"><span class="os-pagelink-icon"');
    expect(html).toContain('<a href="/d/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"><span class="os-pagelink-icon"');
    expect(fromHtml(html).toJson()).toEqual(doc.toJson());
  });

  test("a link the writer refuses opens no anchor, so the chip keeps its own", () => {
    const doc = new Doc(nodeFromJson(page([{ type: "link", attrs: { href: "javascript:alert(1)" } }])));
    const html = toHtml(doc, HtmlOpts.default());
    expect(html).not.toContain("javascript:");
    expect(html).toContain('<a href="#e-procurement.order-PO-1"><span class="os-pagelink-icon"');
    expect(nestedAnchor(html)).toBe(false);
  });
});
