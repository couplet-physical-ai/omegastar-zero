// The previous `toHtml` vocabulary (`data-type` elements, `details`, `a[data-type=embed]`, before the `DocStatic`
// structure) still reads back exactly, so pages and pastes saved from it keep everything.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type Doc, fromHtml, validate } from "../index.ts";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";

const FIXTURE = readFileSync(
  new URL("../../../../../contract/docs/schema/fixtures/every-node.json", import.meta.url),
  "utf8",
);

/** `toHtml(every-node, anchors)` as written by commit 15f33c0. */
const LEGACY = [
  "<div class=\"os-doc\"><h1 data-block-id=\"h1aaaaaaaa\" id=\"h-h1aaaaaaaa\">Every node</h1>",
  "<p data-block-id=\"p1aaaaaaaa\" id=\"b-p1aaaaaaaa\" data-text-align=\"center\" data-indent=\"1\">",
  "<strong>bold </strong><em><u>italic underline </u></em><s>strike </s>",
  "<a href=\"https://example.com/x?y=1\" rel=\"noopener noreferrer\" target=\"_blank\"><code>linked code",
  "</code></a> <span data-type=\"textColor\" data-color=\"red\">red</span> <mark data-color=\"yellow\">marked",
  "</mark> H<sub>2</sub>O x<sup>2</sup><br>",
  "<a data-type=\"pageLink\" data-page-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\" data-target-block-id=\"h1",
  "aaaaaaaa\" href=\"/d/019a8f2e-7c1d-7a3b-9c2e-0123456789ab#b-h1aaaaaaaa\">Linked page</a> ",
  "<a data-type=\"entityLink\" data-kind=\"procurement.order\" data-id=\"PO-1042\" data-label=\"PO-1042\">PO-10",
  "42</a> ",
  "<span data-type=\"mention\" data-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789ac\" data-email=\"ana.ruiz@example.c",
  "om\" data-label=\"Ana Ruiz\">@Ana Ruiz</span> ",
  "<time data-type=\"date\" data-date=\"2026-11-13\" datetime=\"2026-11-13\">Nov 13, 2026</time> ",
  "<span data-type=\"status\" data-tone=\"info\">In progress</span> ",
  "<span data-type=\"emoji\" data-name=\"rocket\">🚀</span> ",
  "<span data-type=\"math\" data-latex=\"E = mc^2\">E = mc^2</span></p>",
  "<ul data-block-id=\"ul1aaaaaaa\" id=\"b-ul1aaaaaaa\"><li data-block-id=\"li1aaaaaaa\" id=\"b-li1aaaaaaa\">",
  "<p data-block-id=\"p2aaaaaaaa\" id=\"b-p2aaaaaaaa\">one</p>",
  "<ol data-block-id=\"ol1aaaaaaa\" id=\"b-ol1aaaaaaa\" start=\"3\">",
  "<li data-block-id=\"li2aaaaaaa\" id=\"b-li2aaaaaaa\">",
  "<p data-block-id=\"p3aaaaaaaa\" id=\"b-p3aaaaaaaa\">three</p></li></ol></li></ul>",
  "<ul data-type=\"taskList\" data-block-id=\"tl1aaaaaaa\" id=\"b-tl1aaaaaaa\">",
  "<li data-type=\"taskItem\" data-block-id=\"ti1aaaaaaa\" id=\"b-ti1aaaaaaa\" data-checked=\"true\">",
  "<input type=\"checkbox\" disabled checked><div><p data-block-id=\"p4aaaaaaaa\" id=\"b-p4aaaaaaaa\">done",
  "</p></div></li></ul><ul data-type=\"decisionList\" data-block-id=\"dl1aaaaaaa\" id=\"b-dl1aaaaaaa\">",
  "<li data-type=\"decisionItem\" data-block-id=\"di1aaaaaaa\" id=\"b-di1aaaaaaa\" data-state=\"decided\">",
  "<span class=\"os-decision-glyph\" aria-hidden=\"true\">◆</span>Ship Docs in S2</li></ul>",
  "<blockquote data-block-id=\"bq1aaaaaaa\" id=\"b-bq1aaaaaaa\">",
  "<p data-block-id=\"p5aaaaaaaa\" id=\"b-p5aaaaaaaa\">quoted</p></blockquote>",
  "<pre data-block-id=\"cb1aaaaaaa\" id=\"b-cb1aaaaaaa\" data-language=\"rust\" data-title=\"main.rs\" data-lin",
  "e-numbers=\"true\"><code class=\"language-rust\">fn main() {\n    println!(&quot;hi&quot;);\n}</code>",
  "</pre><hr data-block-id=\"hr1aaaaaaa\" id=\"b-hr1aaaaaaa\">",
  "<table data-block-id=\"tb1aaaaaaa\" id=\"b-tb1aaaaaaa\" data-numbered=\"true\" data-layout=\"wide\">",
  "<colgroup><col data-width=\"160\"><col></colgroup><tbody><tr><th data-colwidth=\"160\">",
  "<p data-block-id=\"p6aaaaaaaa\" id=\"b-p6aaaaaaaa\">Name</p></th><th>",
  "<p data-block-id=\"p7aaaaaaaa\" id=\"b-p7aaaaaaaa\">Value</p></th></tr><tr>",
  "<td data-colwidth=\"160,240\" data-background=\"green\" colspan=\"2\">",
  "<p data-block-id=\"p8aaaaaaaa\" id=\"b-p8aaaaaaaa\">merged</p></td></tr></tbody></table>",
  "<figure data-type=\"image\" data-block-id=\"im1aaaaaaa\" id=\"b-im1aaaaaaa\" data-attachment-id=\"019a8f2e-",
  "7c1d-7a3b-9c2e-0123456789ad\" data-blob-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789ae\" data-width=\"480\" da",
  "ta-natural-width=\"1200\" data-natural-height=\"800\">",
  "<img src=\"/api/v1/docs/attachments/019a8f2e-7c1d-7a3b-9c2e-0123456789ad/content\" alt=\"A chart\" width",
  "=\"480\" height=\"320\"><figcaption>Figure 1</figcaption></figure>",
  "<div data-type=\"file\" data-block-id=\"fi1aaaaaaa\" id=\"b-fi1aaaaaaa\" data-attachment-id=\"019a8f2e-7c1d",
  "-7a3b-9c2e-0123456789af\" data-blob-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789b0\" data-name=\"spec.pdf\" da",
  "ta-size=\"123456\" data-mime=\"application/pdf\">",
  "<a href=\"/api/v1/docs/attachments/019a8f2e-7c1d-7a3b-9c2e-0123456789af/content\">spec.pdf</a>",
  "<span class=\"os-file-meta\">120.6 KB</span></div>",
  "<a data-type=\"embed\" data-block-id=\"em1aaaaaaa\" id=\"b-em1aaaaaaa\" data-provider=\"youtube\" href=\"http",
  "s://www.youtube.com/watch?v=dQw4w9WgXcQ\" rel=\"noopener noreferrer\" target=\"_blank\">https://www.youtu",
  "be.com/watch?v=dQw4w9WgXcQ</a>",
  "<a data-type=\"linkCard\" data-block-id=\"lc1aaaaaaa\" id=\"b-lc1aaaaaaa\" href=\"https://example.com/\" rel",
  "=\"noopener noreferrer\" target=\"_blank\">https://example.com/</a>",
  "<div data-type=\"panel\" data-block-id=\"pn1aaaaaaa\" id=\"b-pn1aaaaaaa\" data-kind=\"warning\">",
  "<span class=\"os-panel-glyph\" aria-hidden=\"true\">⚠</span>",
  "<p data-block-id=\"p9aaaaaaaa\" id=\"b-p9aaaaaaaa\">Careful</p></div>",
  "<details data-type=\"expand\" data-block-id=\"ex1aaaaaaa\" id=\"b-ex1aaaaaaa\"><summary>Details</summary>",
  "<p data-block-id=\"paaaaaaaaa\" id=\"b-paaaaaaaaa\">Hidden</p></details>",
  "<div data-type=\"columns\" data-block-id=\"co1aaaaaaa\" id=\"b-co1aaaaaaa\">",
  "<div data-type=\"column\" data-width=\"33.3\"><p data-block-id=\"pbaaaaaaaa\" id=\"b-pbaaaaaaaa\">left</p>",
  "</div><div data-type=\"column\" data-width=\"66.7\">",
  "<p data-block-id=\"pcaaaaaaaa\" id=\"b-pcaaaaaaaa\">right</p></div></div>",
  "<div data-type=\"toc\" data-block-id=\"tc1aaaaaaa\" id=\"b-tc1aaaaaaa\"><ul class=\"os-toc-list\">",
  "<li data-level=\"1\"><a href=\"#h-h1aaaaaaaa\">Every node</a></li></ul></div>",
  "<div data-type=\"childPages\" data-block-id=\"cp1aaaaaaa\" id=\"b-cp1aaaaaaa\" data-depth=\"2\"></div>",
  "<div data-type=\"include\" data-block-id=\"in1aaaaaaa\" id=\"b-in1aaaaaaa\" data-page-id=\"019a8f2e-7c1d-7a",
  "3b-9c2e-0123456789ab\" data-target-block-id=\"pn1aaaaaaa\">",
  "<a href=\"/d/019a8f2e-7c1d-7a3b-9c2e-0123456789ab#b-pn1aaaaaaa\">Included page</a></div>",
  "<pre data-type=\"mathBlock\" data-block-id=\"mb1aaaaaaa\" id=\"b-mb1aaaaaaa\">\\int_0^1 x^2 \\, dx = \\tfrac{",
  "1}{3}</pre>",
  "<pre data-type=\"diagram\" data-block-id=\"dg1aaaaaaa\" id=\"b-dg1aaaaaaa\">graph TD\n  A --&gt; B</pre>",
  "<p data-block-id=\"pdaaaaaaaa\" id=\"b-pdaaaaaaaa\"></p></div>",
].join("");

/** The fixture matches `LEGACY` by clearing the second header's width and removing the extra embed. */
function fixture(): Doc {
  const v = json.parse(FIXTURE) as JsonObject;
  const blocks = v["content"] as Json[];
  const table = blocks[8] as JsonObject;
  const row = (table["content"] as Json[])[0] as JsonObject;
  const header = (row["content"] as Json[])[1] as JsonObject;
  json.set(header["attrs"] as JsonObject, "colwidth", null);
  v["content"] = blocks.filter((b) => !json.eq(json.get((b as JsonObject)["attrs"] as JsonObject, "blockId"), "em2aaaaaaa"));
  return validate(v);
}

function expectDocEq(a: Doc, b: Doc, msg?: string): void {
  if (!a.eq(b)) expect(json.stringify(a.toJson()), msg).toBe(json.stringify(b.toJson()));
  expect(a.eq(b), msg).toBe(true);
}

describe("html_legacy", () => {
  test("legacy_markup_reads_back_exactly", () => {
    expect(LEGACY.includes('<details data-type="expand"') && LEGACY.includes('<a data-type="embed"')).toBe(true);
    expectDocEq(fromHtml(LEGACY), fixture());
  });

  test("legacy_trailing_breaks_and_placeholders_read_back", () => {
    const doc = fromHtml('<div class="os-doc"><p>a<br><br></p><pre data-type="mathBlock">\n\nx</pre></div>');
    const kinds = (doc.blocks()[0]?.content ?? []).map((n) => n.type);
    expect(kinds, "the second <br> was the browser's").toEqual(["text", "hardBreak"]);
    expect(doc.blocks()[1]?.plainText(), "the parser drops the newline written after <pre>").toBe("\nx");
    const emoji = fromHtml('<span data-type="emoji" data-name="rocket">:rocket:</span>');
    const atom = emoji.blocks()[0]?.content[0];
    expect([atom?.attrStr("name"), atom?.attrStr("char")], ":name: was a placeholder").toEqual(["rocket", undefined]);
  });
});
