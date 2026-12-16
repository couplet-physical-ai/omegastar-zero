// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The previous `to_html` vocabulary (`data-type` elements, `details`, `a[data-type=embed]`, before the `DocStatic`
//! structure) still reads back exactly, so pages and pastes saved from it keep everything.
use omz_docmodel::{Doc, from_html, validate};
use serde_json::Value;

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../../../contract/docs/schema/fixtures/every-node.json");

    /// `to_html(every-node, anchors)` as written by commit 15f33c0.
    const LEGACY: &str = concat!(
        r##"<div class="os-doc"><h1 data-block-id="h1aaaaaaaa" id="h-h1aaaaaaaa">Every node</h1>"##,
        r##"<p data-block-id="p1aaaaaaaa" id="b-p1aaaaaaaa" data-text-align="center" data-indent="1">"##,
        r##"<strong>bold </strong><em><u>italic underline </u></em><s>strike </s>"##,
        r##"<a href="https://example.com/x?y=1" rel="noopener noreferrer" target="_blank"><code>linked code"##,
        r##"</code></a> <span data-type="textColor" data-color="red">red</span> <mark data-color="yellow">marked"##,
        r##"</mark> H<sub>2</sub>O x<sup>2</sup><br>"##,
        r##"<a data-type="pageLink" data-page-id="019a8f2e-7c1d-7a3b-9c2e-0123456789ab" data-target-block-id="h1"##,
        r##"aaaaaaaa" href="/d/019a8f2e-7c1d-7a3b-9c2e-0123456789ab#b-h1aaaaaaaa">Linked page</a> "##,
        r##"<a data-type="entityLink" data-kind="procurement.order" data-id="PO-1042" data-label="PO-1042">PO-10"##,
        r##"42</a> "##,
        r##"<span data-type="mention" data-id="019a8f2e-7c1d-7a3b-9c2e-0123456789ac" data-email="ana.ruiz@example.c"##,
        r##"om" data-label="Ana Ruiz">@Ana Ruiz</span> "##,
        r##"<time data-type="date" data-date="2026-11-13" datetime="2026-11-13">Nov 13, 2026</time> "##,
        r##"<span data-type="status" data-tone="info">In progress</span> "##,
        r##"<span data-type="emoji" data-name="rocket">🚀</span> "##,
        r##"<span data-type="math" data-latex="E = mc^2">E = mc^2</span></p>"##,
        r##"<ul data-block-id="ul1aaaaaaa" id="b-ul1aaaaaaa"><li data-block-id="li1aaaaaaa" id="b-li1aaaaaaa">"##,
        r##"<p data-block-id="p2aaaaaaaa" id="b-p2aaaaaaaa">one</p>"##,
        r##"<ol data-block-id="ol1aaaaaaa" id="b-ol1aaaaaaa" start="3">"##,
        r##"<li data-block-id="li2aaaaaaa" id="b-li2aaaaaaa">"##,
        r##"<p data-block-id="p3aaaaaaaa" id="b-p3aaaaaaaa">three</p></li></ol></li></ul>"##,
        r##"<ul data-type="taskList" data-block-id="tl1aaaaaaa" id="b-tl1aaaaaaa">"##,
        r##"<li data-type="taskItem" data-block-id="ti1aaaaaaa" id="b-ti1aaaaaaa" data-checked="true">"##,
        r##"<input type="checkbox" disabled checked><div><p data-block-id="p4aaaaaaaa" id="b-p4aaaaaaaa">done"##,
        r##"</p></div></li></ul><ul data-type="decisionList" data-block-id="dl1aaaaaaa" id="b-dl1aaaaaaa">"##,
        r##"<li data-type="decisionItem" data-block-id="di1aaaaaaa" id="b-di1aaaaaaa" data-state="decided">"##,
        r##"<span class="os-decision-glyph" aria-hidden="true">◆</span>Ship Docs in S2</li></ul>"##,
        r##"<blockquote data-block-id="bq1aaaaaaa" id="b-bq1aaaaaaa">"##,
        r##"<p data-block-id="p5aaaaaaaa" id="b-p5aaaaaaaa">quoted</p></blockquote>"##,
        r##"<pre data-block-id="cb1aaaaaaa" id="b-cb1aaaaaaa" data-language="rust" data-title="main.rs" data-lin"##,
        r##"e-numbers="true"><code class="language-rust">fn main() {
    println!(&quot;hi&quot;);
}</code>"##,
        r##"</pre><hr data-block-id="hr1aaaaaaa" id="b-hr1aaaaaaa">"##,
        r##"<table data-block-id="tb1aaaaaaa" id="b-tb1aaaaaaa" data-numbered="true" data-layout="wide">"##,
        r##"<colgroup><col data-width="160"><col></colgroup><tbody><tr><th data-colwidth="160">"##,
        r##"<p data-block-id="p6aaaaaaaa" id="b-p6aaaaaaaa">Name</p></th><th>"##,
        r##"<p data-block-id="p7aaaaaaaa" id="b-p7aaaaaaaa">Value</p></th></tr><tr>"##,
        r##"<td data-colwidth="160,240" data-background="green" colspan="2">"##,
        r##"<p data-block-id="p8aaaaaaaa" id="b-p8aaaaaaaa">merged</p></td></tr></tbody></table>"##,
        r##"<figure data-type="image" data-block-id="im1aaaaaaa" id="b-im1aaaaaaa" data-attachment-id="019a8f2e-"##,
        r##"7c1d-7a3b-9c2e-0123456789ad" data-blob-id="019a8f2e-7c1d-7a3b-9c2e-0123456789ae" data-width="480" da"##,
        r##"ta-natural-width="1200" data-natural-height="800">"##,
        r##"<img src="/api/v1/docs/attachments/019a8f2e-7c1d-7a3b-9c2e-0123456789ad/content" alt="A chart" width"##,
        r##"="480" height="320"><figcaption>Figure 1</figcaption></figure>"##,
        r##"<div data-type="file" data-block-id="fi1aaaaaaa" id="b-fi1aaaaaaa" data-attachment-id="019a8f2e-7c1d"##,
        r##"-7a3b-9c2e-0123456789af" data-blob-id="019a8f2e-7c1d-7a3b-9c2e-0123456789b0" data-name="spec.pdf" da"##,
        r##"ta-size="123456" data-mime="application/pdf">"##,
        r##"<a href="/api/v1/docs/attachments/019a8f2e-7c1d-7a3b-9c2e-0123456789af/content">spec.pdf</a>"##,
        r##"<span class="os-file-meta">120.6 KB</span></div>"##,
        r##"<a data-type="embed" data-block-id="em1aaaaaaa" id="b-em1aaaaaaa" data-provider="youtube" href="http"##,
        r##"s://www.youtube.com/watch?v=dQw4w9WgXcQ" rel="noopener noreferrer" target="_blank">https://www.youtu"##,
        r##"be.com/watch?v=dQw4w9WgXcQ</a>"##,
        r##"<a data-type="linkCard" data-block-id="lc1aaaaaaa" id="b-lc1aaaaaaa" href="https://example.com/" rel"##,
        r##"="noopener noreferrer" target="_blank">https://example.com/</a>"##,
        r##"<div data-type="panel" data-block-id="pn1aaaaaaa" id="b-pn1aaaaaaa" data-kind="warning">"##,
        r##"<span class="os-panel-glyph" aria-hidden="true">⚠</span>"##,
        r##"<p data-block-id="p9aaaaaaaa" id="b-p9aaaaaaaa">Careful</p></div>"##,
        r##"<details data-type="expand" data-block-id="ex1aaaaaaa" id="b-ex1aaaaaaa"><summary>Details</summary>"##,
        r##"<p data-block-id="paaaaaaaaa" id="b-paaaaaaaaa">Hidden</p></details>"##,
        r##"<div data-type="columns" data-block-id="co1aaaaaaa" id="b-co1aaaaaaa">"##,
        r##"<div data-type="column" data-width="33.3"><p data-block-id="pbaaaaaaaa" id="b-pbaaaaaaaa">left</p>"##,
        r##"</div><div data-type="column" data-width="66.7">"##,
        r##"<p data-block-id="pcaaaaaaaa" id="b-pcaaaaaaaa">right</p></div></div>"##,
        r##"<div data-type="toc" data-block-id="tc1aaaaaaa" id="b-tc1aaaaaaa"><ul class="os-toc-list">"##,
        r##"<li data-level="1"><a href="#h-h1aaaaaaaa">Every node</a></li></ul></div>"##,
        r##"<div data-type="childPages" data-block-id="cp1aaaaaaa" id="b-cp1aaaaaaa" data-depth="2"></div>"##,
        r##"<div data-type="include" data-block-id="in1aaaaaaa" id="b-in1aaaaaaa" data-page-id="019a8f2e-7c1d-7a"##,
        r##"3b-9c2e-0123456789ab" data-target-block-id="pn1aaaaaaa">"##,
        r##"<a href="/d/019a8f2e-7c1d-7a3b-9c2e-0123456789ab#b-pn1aaaaaaa">Included page</a></div>"##,
        r##"<pre data-type="mathBlock" data-block-id="mb1aaaaaaa" id="b-mb1aaaaaaa">\int_0^1 x^2 \, dx = \tfrac{"##,
        r##"1}{3}</pre>"##,
        r##"<pre data-type="diagram" data-block-id="dg1aaaaaaa" id="b-dg1aaaaaaa">graph TD
  A --&gt; B</pre>"##,
        r##"<p data-block-id="pdaaaaaaaa" id="b-pdaaaaaaaa"></p></div>"##
    );

    /// The fixture `LEGACY` was rendered from: the copy before docs/editor e35e3dc gave the second header `[240]`, and
    /// before 9c09e2a added the Figma embed `em2aaaaaaa`.
    fn fixture() -> Doc {
        let mut json: Value =
            serde_json::from_str(FIXTURE).unwrap_or_else(|e| panic!("fixture: {e}"));
        json["content"][8]["content"][0]["content"][1]["attrs"]["colwidth"] = Value::Null;
        if let Some(blocks) = json["content"].as_array_mut() {
            blocks.retain(|b| b["attrs"]["blockId"] != "em2aaaaaaa");
        }
        validate(json).unwrap_or_else(|e| panic!("fixture must validate: {e}"))
    }

    #[test]
    fn legacy_markup_reads_back_exactly() {
        assert!(
            LEGACY.contains("<details data-type=\"expand\"")
                && LEGACY.contains("<a data-type=\"embed\"")
        );
        assert_eq!(from_html(LEGACY), fixture());
    }

    #[test]
    fn legacy_trailing_breaks_and_placeholders_read_back() {
        let doc = from_html(
            "<div class=\"os-doc\"><p>a<br><br></p><pre data-type=\"mathBlock\">\n\nx</pre></div>",
        );
        let kinds: Vec<&str> = doc.blocks()[0]
            .content
            .iter()
            .map(|n| n.kind.as_str())
            .collect();
        assert_eq!(
            kinds,
            ["text", "hardBreak"],
            "the second <br> was the browser's"
        );
        assert_eq!(
            doc.blocks()[1].plain_text(),
            "\nx",
            "the parser drops the newline written after <pre>"
        );
        let emoji = from_html("<span data-type=\"emoji\" data-name=\"rocket\">:rocket:</span>");
        let atom = &emoji.blocks()[0].content[0];
        assert_eq!(
            (atom.attr_str("name"), atom.attr_str("char")),
            (Some("rocket"), None),
            ":name: was a placeholder"
        );
    }
}
