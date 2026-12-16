//! HTML in and out: the editor-vocabulary round trip, an XSS corpus, generated documents, hostile sizes, and pastes
//! from Google Docs, Word, Confluence and Slack. `lossy_cases_are_pinned` lists everything `from_html` loses.
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
#![expect(
    clippy::too_many_lines,
    reason = "one test walks through a whole fixture"
)]
use html5ever::TokenizerResult;
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::{
    BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts,
};
use omz_docmodel::{
    Doc, HtmlOpts, MAX_DEPTH, Mark, Node, doc_schema, from_html, repair, to_html, validate,
};
use proptest::prelude::*;
use serde_json::{Map, Value, json};
use std::cell::RefCell;
use std::env;
use std::fmt::Write as _;
use std::sync::Arc;
use std::time::{Duration, Instant};

#[cfg(test)]
fn depth(n: &Node) -> usize {
    let mut max = 0;
    let mut stack = vec![(n, 1)];
    while let Some((n, d)) = stack.pop() {
        max = max.max(d);
        stack.extend(n.content.iter().map(|c| (c, d + 1)));
    }
    max
}

/// Cases per property run (`DOCMODEL_CASES` raises it for a soak).
#[cfg(test)]
fn cases(default: u32) -> u32 {
    env::var("DOCMODEL_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::collection;
    use proptest::option;
    use proptest::sample;
    use std::mem;

    const FIXTURE: &str = include_str!("../../../contract/docs/schema/fixtures/every-node.json");

    /// Attrs the every-node fixture loses through HTML: only the mention's email (never written). Keep this list exact.
    const FIXTURE_LOSSY: &[(&str, &str)] = &[("mention", "email")];

    fn fixture() -> Doc {
        let json: Value = serde_json::from_str(FIXTURE).unwrap_or_else(|e| panic!("fixture: {e}"));
        validate(json).unwrap_or_else(|e| panic!("fixture must validate: {e}"))
    }

    fn html(doc: &Doc) -> String {
        to_html(doc, &HtmlOpts::default())
    }

    /// `from_html` output must pass strict validation unchanged (it is already canonical).
    fn valid(doc: &Doc) -> Doc {
        let v = validate(doc.to_json())
            .unwrap_or_else(|e| panic!("from_html made an invalid doc: {e}\n{}", doc.to_json()));
        assert_eq!(&v, doc, "validate changed what from_html produced");
        v
    }

    fn without_lossy(mut v: Value, lossy: &[(&str, &str)]) -> Value {
        if let Some(kind) = v.get("type").and_then(Value::as_str).map(String::from)
            && let Some(attrs) = v.get_mut("attrs").and_then(Value::as_object_mut)
        {
            lossy.iter().filter(|(k, _)| *k == kind).for_each(|(_, a)| {
                attrs.remove(*a);
            });
        }
        if let Some(kids) = v.get_mut("content").and_then(Value::as_array_mut) {
            let taken = mem::take(kids);
            *kids = taken.into_iter().map(|c| without_lossy(c, lossy)).collect();
        }
        v
    }

    /// A compact view for paste assertions: kinds, non-default attrs (no block ids), marks, text.
    fn sketch(doc: &Doc) -> String {
        doc.blocks()
            .iter()
            .map(node_sketch)
            .collect::<Vec<_>>()
            .join(" | ")
    }

    fn node_sketch(n: &Node) -> String {
        let marks: String = n.marks.iter().map(mark_sketch).collect();
        if n.is_text() {
            return format!("{:?}{marks}", n.text.as_deref().unwrap_or(""));
        }
        let kids = n
            .content
            .iter()
            .map(node_sketch)
            .collect::<Vec<_>>()
            .join(", ");
        let kids = if kids.is_empty() {
            kids
        } else {
            format!("[{kids}]")
        };
        format!("{}{}{marks}{kids}", n.kind, attrs_sketch(n))
    }

    fn attrs_sketch(n: &Node) -> String {
        let spec = doc_schema().node(&n.kind).map(|(_, s)| s);
        let changed: Vec<String> = n
            .attrs
            .iter()
            .filter(|(k, v)| {
                *k != "blockId"
                    && spec
                        .and_then(|s| s.attr(k))
                        .is_none_or(|a| a.default != **v)
            })
            .map(|(k, v)| {
                format!(
                    "{k}={}",
                    v.as_str().map_or_else(|| v.to_string(), String::from)
                )
            })
            .collect();
        if changed.is_empty() {
            String::new()
        } else {
            format!("{{{}}}", changed.join(","))
        }
    }

    fn mark_sketch(m: &Mark) -> String {
        let vals: Vec<String> = m
            .attrs
            .values()
            .map(|v| v.as_str().map_or_else(|| v.to_string(), String::from))
            .collect();
        if vals.is_empty() {
            format!("+{}", m.kind)
        } else {
            format!("+{}({})", m.kind, vals.join(","))
        }
    }

    #[test]
    fn every_node_fixture_round_trips_exactly() {
        let doc = fixture();
        let expected = without_lossy(doc.to_json(), FIXTURE_LOSSY);
        let wide = "wide".parse().unwrap_or_else(|e| panic!("{e}"));
        let variants = [
            HtmlOpts::default(),
            HtmlOpts {
                anchors: true,
                width: wide,
                ..HtmlOpts::default()
            },
            HtmlOpts {
                standalone: true,
                title: Some("Every node".into()),
                ..HtmlOpts::default()
            },
        ];
        for opts in variants {
            let out = to_html(&doc, &opts);
            audit(&out, opts.standalone).unwrap_or_else(|e| panic!("{e}\n{out}"));
            let back = from_html(&out);
            assert_eq!(
                without_lossy(back.to_json(), FIXTURE_LOSSY),
                expected,
                "{opts:?}\n{out}"
            );
            valid(&back);
        }
    }

    #[test]
    fn output_follows_the_docstatic_structure() {
        let out = to_html(
            &fixture(),
            &HtmlOpts {
                anchors: true,
                ..HtmlOpts::default()
            },
        );
        for needle in [
            "<div class=\"os-doc os-doc--narrow\" data-static=\"true\"><div><div class=\"os-doc-body\"><h1 data-block-id=\"h1aaaaaaaa\" id=\"h-h1aaaaaaaa\">Every node</h1>",
            "<p data-block-id=\"p1aaaaaaaa\" id=\"b-p1aaaaaaaa\" data-indent=\"1\" style=\"text-align:center\">",
            "<span class=\"node-math os-node\"><span class=\"os-math\" data-latex=\"E = mc^2\"><span class=\"os-math-src\">E = mc^2</span></span></span><br class=\"ProseMirror-trailingBreak\"></p>",
            "<li data-type=\"taskItem\" data-checked=\"true\" data-block-id=\"ti1aaaaaaa\" id=\"b-ti1aaaaaaa\"><label><input type=\"checkbox\" disabled checked aria-label=\"Completed task\"></label><div>",
            "<li class=\"node-decisionItem os-node\"><div class=\"os-decision\" data-state=\"decided\" data-block-id=\"di1aaaaaaa\" id=\"b-di1aaaaaaa\"><span class=\"os-decision-glyph\" role=\"img\" aria-label=\"Decided\"></span><div class=\"os-decision-body\"><div>Ship Docs in S2</div></div></div></li>",
            "<div class=\"node-panel os-node\"><div class=\"os-panel\" data-kind=\"warning\" data-block-id=\"pn1aaaaaaa\" id=\"b-pn1aaaaaaa\" role=\"note\" aria-label=\"Warning\"><div class=\"os-panel-head\"><span class=\"os-panel-glyph\" aria-hidden=\"true\"></span><span class=\"os-panel-label\">Warning</span></div><div class=\"os-panel-body\"><div><p",
            "<span class=\"os-status\" data-tone=\"info\"><span class=\"os-status-dot\" aria-hidden=\"true\"></span><span class=\"os-status-text\">In progress</span></span>",
            "<span data-type=\"textColor\" data-color=\"red\">red</span>",
            "<mark data-color=\"yellow\">marked</mark>",
            "<div class=\"os-code has-lines\" style=\"--os-ln:2\" data-language=\"rust\" data-block-id=\"cb1aaaaaaa\" id=\"b-cb1aaaaaaa\"><div class=\"os-code-head\"><span class=\"os-code-title\">main.rs</span><span class=\"os-code-lang\">Rust</span><span class=\"os-code-actions\"></span></div><div class=\"os-code-body\"><pre><code class=\"language-rust\"><div>fn main() {",
            "<div class=\"tableWrapper\" data-block-id=\"tb1aaaaaaa\" id=\"b-tb1aaaaaaa\" data-numbered=\"true\" data-layout=\"wide\"><table style=\"width:400px\"><colgroup><col style=\"width:160px\"><col style=\"width:240px\"></colgroup><tbody>",
            "<td colspan=\"2\" data-colwidth=\"160,240\" data-background=\"green\">",
            "<div class=\"os-embed-frame\" style=\"padding-bottom:56.250%\"><div class=\"os-embed-poster\"><button type=\"button\" class=\"os-embed-play\" aria-label=\"Load YouTube\">",
            "<span class=\"os-embed-poster-text\"><b>YouTube</b><span>youtube.com</span></span></button></div></div><div class=\"os-embed-foot\"><span class=\"os-embed-label\">YouTube</span><a href=\"https://www.youtube.com/watch?v=dQw4w9WgXcQ\">Open </a></div>",
            "<div class=\"os-embed is-row\" data-provider=\"figma\" data-block-id=\"em2aaaaaaa\" id=\"b-em2aaaaaaa\"><div class=\"os-embed-frame\"><div class=\"os-embed-row\"><span class=\"os-embed-row-glyph\" aria-hidden=\"true\"></span><span class=\"os-embed-poster-text\"><b>Figma</b><span>figma.com</span></span><a class=\"os-embed-row-open\" href=\"https://www.figma.com/file/AbC123xyz/Design-review\">Open</a><button type=\"button\" class=\"os-embed-play\" aria-label=\"Load Figma\">Load</button></div></div></div></div>",
            "<button type=\"button\" class=\"os-expand-toggle\" aria-expanded=\"false\" aria-label=\"Expand\"></button><span class=\"os-expand-title\">Details</span></div><div class=\"os-expand-body\" style=\"display:none\"><div>",
            "<div class=\"os-diagram-out\"><pre class=\"os-diagram-src\">graph TD\n  A --&gt; B</pre></div><pre class=\"os-source is-collapsed\"><code><div>graph TD\n  A --&gt; B</div></code></pre>",
            "<span class=\"os-pagelink\" data-page-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\" data-target-block-id=\"h1aaaaaaaa\"><a href=\"/d/019a8f2e-7c1d-7a3b-9c2e-0123456789ab#b-h1aaaaaaaa\"><span class=\"os-pagelink-icon\" aria-hidden=\"true\"></span><span class=\"os-pagelink-title\">Linked page</span></a></span>",
            "<nav class=\"os-toc\" aria-label=\"Table of contents\" data-block-id=\"tc1aaaaaaa\" id=\"b-tc1aaaaaaa\"><ol><li style=\"padding-left:0px\"><a href=\"#h-h1aaaaaaaa\">Every node</a></li></ol></nav>",
            "<p data-block-id=\"pdaaaaaaaa\" id=\"b-pdaaaaaaaa\"><br class=\"ProseMirror-trailingBreak\"></p></div></div></div>",
        ] {
            assert!(out.contains(needle), "missing {needle}\n{out}");
        }
        for internal in [
            "react-renderer",
            "data-node-view",
            "contenteditable",
            "ProseMirror-separator",
            "<iframe",
            "<svg",
        ] {
            assert!(!out.contains(internal), "{internal} in {out}");
        }
        let plain = to_html(&fixture(), &HtmlOpts::default());
        assert!(
            !plain.contains(" id=\"b-") && plain.contains(" id=\"h-h1aaaaaaaa\""),
            "headings always anchor, blocks only on request"
        );
    }

    // ---- XSS: every tag, attribute and URL of the output is checked with a real HTML tokenizer.

    struct Collect(RefCell<Vec<Tag>>);

    impl TokenSink for Collect {
        type Handle = ();

        fn process_token(&self, token: Token, _line: u64) -> TokenSinkResult<()> {
            if let Token::TagToken(t) = token {
                self.0.borrow_mut().push(t);
            }
            TokenSinkResult::Continue
        }
    }

    fn tags_of(html: &str) -> Vec<Tag> {
        let tok = Tokenizer::new(Collect(RefCell::new(Vec::new())), TokenizerOpts::default());
        let input = BufferQueue::default();
        input.push_back(StrTendril::from_slice(html));
        match tok.feed(&input) {
            TokenizerResult::Done
            | TokenizerResult::Script(())
            | TokenizerResult::EncodingIndicator(_) => {}
        }
        tok.end();
        tok.sink.0.into_inner()
    }

    const TAGS: &[&str] = &[
        "div",
        "p",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "ul",
        "ol",
        "li",
        "blockquote",
        "pre",
        "code",
        "hr",
        "table",
        "colgroup",
        "col",
        "tbody",
        "tr",
        "th",
        "td",
        "figure",
        "img",
        "figcaption",
        "a",
        "span",
        "details",
        "summary",
        "br",
        "strong",
        "em",
        "u",
        "s",
        "sub",
        "sup",
        "mark",
        "time",
        "input",
        "button",
        "label",
        "nav",
        "b",
    ];
    const PAGE_TAGS: &[&str] = &["html", "head", "meta", "title", "style", "body"];
    const ATTRS: &[&str] = &[
        "class",
        "id",
        "href",
        "rel",
        "target",
        "src",
        "alt",
        "width",
        "height",
        "start",
        "type",
        "colspan",
        "rowspan",
        "datetime",
        "disabled",
        "checked",
        "aria-hidden",
        "aria-label",
        "aria-expanded",
        "role",
        "title",
        "download",
        "loading",
        "decoding",
        "style",
    ];
    /// Inline styles `to_html` may write: alignment, sizes, column flex, embed ratio, hidden parts, line-number width.
    const STYLES: &[&str] = &[
        r"^text-align:(left|center|right|justify)$",
        r"^(width|min-width|height|padding-left):\d+px$",
        r"^flex:\d+(\.\d+)? 1 0%$",
        r"^padding-bottom:\d+\.\d{3}%$",
        r"^display:none$",
        r"^aspect-ratio:\d+ / \d+$",
        r"^--os-ln:\d+$",
    ];
    const PAGE_ATTRS: &[&str] = &["charset", "name", "content", "http-equiv", "lang"];
    const SCHEMES: &[&str] = &["http:", "https:", "mailto:", "tel:", "omegastar:"];

    /// Ok when every tag and attribute is on the allow-list and every URL is http(s)/mailto/tel/omegastar or same-site.
    fn audit(html: &str, standalone: bool) -> Result<(), String> {
        let lower = html.to_ascii_lowercase();
        for bad in [
            "<script", "<iframe", "<object", "<embed", "<svg", "<math", "<form", "<base", "<link",
            "srcdoc",
        ] {
            if lower.contains(bad) {
                return Err(format!("contains {bad}"));
            }
        }
        if !standalone && lower.contains("<style") {
            return Err("a style element outside the standalone page".into());
        }
        tags_of(html)
            .iter()
            .try_for_each(|t| audit_tag(t, standalone))
    }

    fn audit_tag(t: &Tag, standalone: bool) -> Result<(), String> {
        let name: &str = &t.name;
        let page = standalone && PAGE_TAGS.contains(&name);
        if !TAGS.contains(&name) && !page {
            return Err(format!("tag <{name}> ({:?})", t.kind));
        }
        if t.kind == TagKind::EndTag {
            return Ok(());
        }
        typed_controls(t)?;
        t.attrs
            .iter()
            .try_for_each(|a| audit_attr(name, &a.name.local, &a.value, page))
    }

    /// Inputs are checkboxes and buttons plain buttons (never submit controls).
    fn typed_controls(t: &Tag) -> Result<(), String> {
        let typed = |v: &str| {
            t.attrs
                .iter()
                .any(|a| &*a.name.local == "type" && &*a.value == v)
        };
        let ok = match &*t.name {
            "input" => typed("checkbox"),
            "button" => typed("button"),
            _ => true,
        };
        if ok {
            Ok(())
        } else {
            Err(format!("an untyped <{}>", &*t.name))
        }
    }

    fn audit_attr(tag: &str, attr: &str, value: &str, page: bool) -> Result<(), String> {
        let allowed = ATTRS.contains(&attr)
            || attr.starts_with("data-")
            || (page && PAGE_ATTRS.contains(&attr));
        if !allowed || attr.starts_with("on") {
            return Err(format!("attribute {attr} on <{tag}>"));
        }
        let bad = match attr {
            "href" | "src" => !safe_url(value),
            "style" => !safe_style(value),
            _ => false,
        };
        if bad {
            Err(format!("{attr}={value:?} on <{tag}>"))
        } else {
            Ok(())
        }
    }

    fn safe_style(value: &str) -> bool {
        let res: Vec<regex::Regex> = STYLES
            .iter()
            .map(|p| regex::Regex::new(p).unwrap_or_else(|e| panic!("{e}")))
            .collect();
        value
            .split(';')
            .all(|d| res.iter().any(|re| re.is_match(d)))
    }

    /// http(s), mailto, tel, omegastar, a fragment or a same-site path.
    fn safe_url(value: &str) -> bool {
        let v = value.trim().to_ascii_lowercase();
        SCHEMES.iter().any(|s| v.starts_with(s))
            || v.starts_with('#')
            || (v.starts_with('/') && !v.starts_with("//"))
    }

    /// Filter-evasion payloads (OWASP cheat sheet and friends) plus attacks on our own `data-*` vocabulary.
    const XSS: &[&str] = &[
        "<script>alert(1)</script>",
        "<img src=x onerror=alert(1)>",
        "<img src=\"javascript:alert(1)\">",
        "<a href=\"javascript:alert(1)\">x</a>",
        "<a href=\"jav&#x09;ascript:alert(1)\">x</a>",
        "<a href=\"jav&#x0A;ascript:alert(1)\">x</a>",
        "<a href=\" javascript:alert(1)\">x</a>",
        "<a href=\"JaVaScRiPt:alert(1)\">x</a>",
        "<a href=\"&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)\">x</a>",
        "<a href=\"&#0000106&#0000097&#0000118&#0000097&#0000115&#0000099&#0000114&#0000105&#0000112&#0000116&#0000058alert(1)\">x</a>",
        "<a href=\"data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==\">x</a>",
        "<a href=\"vbscript:msgbox(1)\">x</a>",
        "<a href=\"java\0script:alert(1)\">x</a>",
        "<a href=\"//evil.example/x\">x</a>",
        "<a href=\"https://ok.example\" onclick=\"alert(1)\" target=\"_self\">ok</a>",
        "<svg onload=alert(1)>",
        "<svg><script>alert(1)</script></svg>",
        "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>",
        "<iframe src=\"javascript:alert(1)\"></iframe>",
        "<iframe srcdoc=\"<script>alert(1)</script>\"></iframe>",
        "<style>@import 'http://evil.example/x.css';</style>",
        "<div style=\"background:url(javascript:alert(1))\">x</div>",
        "<p title=\"&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;\">x</p>",
        "\"><script>alert(1)</script>",
        "<!--><script>alert(1)</script>-->",
        "<!--[if gte IE 4]><script>alert(1)</script><![endif]-->",
        "<object data=\"javascript:alert(1)\"></object>",
        "<embed src=\"javascript:alert(1)\">",
        "<form action=\"javascript:alert(1)\"><button formaction=\"javascript:alert(1)\">x</button></form>",
        "<input onfocus=alert(1) autofocus>",
        "<body onload=alert(1)>x",
        "<details open ontoggle=alert(1)><summary>s</summary>x</details>",
        "<video><source onerror=\"alert(1)\"></video>",
        "<audio src=x onerror=alert(1)>",
        "<marquee onstart=alert(1)>x</marquee>",
        "<meta http-equiv=\"refresh\" content=\"0;url=javascript:alert(1)\">",
        "<base href=\"javascript:alert(1)//\">",
        "<link rel=stylesheet href=\"http://evil.example/x.css\">",
        "<table background=\"javascript:alert(1)\"><tr><td>x</td></tr></table>",
        "<img src=\"x` `<script>alert(1)</script>\"` `>",
        "<img \"\"\"><script>alert(1)</script>\">",
        "<<script>script>alert(1)<</script>/script>",
        "<scr<script>ipt>alert(1)</script>",
        "<template><script>var a = \"</template><img src=x onerror=alert(1)>\";</script></template>",
        "<noscript><p title=\"</noscript><img src=x onerror=alert(1)>\"></noscript>",
        "<xmp><script>alert(1)</script></xmp>",
        "<textarea><script>alert(1)</script></textarea>",
        "<span data-type=\"mention\" data-email=\"a@b.co\" data-label=\"&quot;&gt;&lt;img src=x onerror=alert(1)&gt;\">x</span>",
        "<a data-type=\"embed\" href=\"javascript:alert(1)\">x</a>",
        "<a data-type=\"linkCard\" href=\"data:text/html,<script>alert(1)</script>\">x</a>",
        "<figure data-type=\"image\" data-src=\"javascript:alert(1)\"><img src=\"javascript:alert(1)\"></figure>",
        "<pre data-language=\"&quot; onmouseover=&quot;alert(1)\">x</pre>",
        "<span data-type=\"textColor\" data-color=\"red&quot; onmouseover=&quot;alert(1)\">x</span>",
        "<div data-type=\"include\" data-page-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\" data-target-block-id=\"x&quot;&gt;&lt;script&gt;\"></div>",
        "<div data-type=\"panel\" data-emoji=\"&lt;script&gt;\">x</div>",
        "<a data-type=\"pageLink\" data-page-id=\"javascript:alert(1)\" href=\"javascript:alert(1)\">x</a>",
        "<time data-type=\"date\" data-date=\"2026-11-13&quot; onclick=&quot;x\">d</time>",
        "<div data-type=\"file\" data-blob-id=\"019a8f2e-7c1d-7a3b-9c2e-0123456789ab\" data-name=\"&lt;/div&gt;&lt;script&gt;\">f</div>",
        "<plaintext><script>alert(1)</script>",
    ];

    #[test]
    fn xss_corpus_never_reaches_the_output() {
        assert!(XSS.len() >= 40);
        for (i, payload) in XSS.iter().enumerate() {
            let doc = valid(&from_html(payload));
            for standalone in [false, true] {
                let out = to_html(
                    &doc,
                    &HtmlOpts {
                        standalone,
                        anchors: true,
                        ..HtmlOpts::default()
                    },
                );
                audit(&out, standalone)
                    .unwrap_or_else(|e| panic!("case {i} {payload:?}: {e}\n{out}"));
            }
        }
    }

    #[test]
    fn hostile_node_trees_are_escaped() {
        let evil = "\"'><script>alert(1)</script><img src=x onerror=alert(1)>";
        let attrs = |pairs: &[(&str, Value)]| {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.clone()))
                .collect::<Map<_, _>>()
        };
        let mut link = Mark::new("link");
        link.attrs
            .insert("href".into(), json!("javascript:alert(1)"));
        let inline = vec![
            Node::text(evil, vec![link]),
            Node::element(
                "mention",
                attrs(&[("email", json!("a@b.co")), ("label", json!(evil))]),
                vec![],
            ),
            Node::element("status", attrs(&[("text", json!("<b onclick=x>"))]), vec![]),
            Node::element(
                "emoji",
                attrs(&[("char", json!("<i>")), ("name", json!("\"x"))]),
                vec![],
            ),
            Node::element("math", attrs(&[("latex", json!(evil))]), vec![]),
            Node::element(
                "entityLink",
                attrs(&[
                    ("kind", json!("po")),
                    ("id", json!(evil)),
                    ("label", json!(evil)),
                ]),
                vec![],
            ),
        ];
        let blocks = vec![
            Node::element("paragraph", Map::new(), inline),
            Node::element(
                "codeBlock",
                Map::new(),
                vec![Node::text("</code></pre><script>alert(1)</script>", vec![])],
            ),
            Node::element(
                "image",
                attrs(&[
                    ("src", json!("https://x.io/a.png")),
                    ("alt", json!(evil)),
                    ("caption", json!(evil)),
                ]),
                vec![],
            ),
            Node::element(
                "file",
                attrs(&[
                    ("blobId", json!("019a8f2e-7c1d-7a3b-9c2e-0123456789ab")),
                    ("name", json!(evil)),
                ]),
                vec![],
            ),
            Node::element("expand", attrs(&[("title", json!(evil))]), vec![]),
        ];
        let doc = repair(Node::element("doc", Map::new(), blocks));
        let out = to_html(
            &doc,
            &HtmlOpts {
                anchors: true,
                ..HtmlOpts::default()
            },
        );
        audit(&out, false).unwrap_or_else(|e| panic!("{e}\n{out}"));
        assert!(
            out.contains("&quot;&#39;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"),
            "{out}"
        );
        assert!(
            !out.contains("a@b.co"),
            "a mention's email is never written: {out}"
        );
        let mut want = doc.to_json();
        want["content"][0]["content"][1]["attrs"]["email"] = Value::Null;
        assert_eq!(
            from_html(&out).to_json(),
            want,
            "escaped payloads read back as the same text, less the email"
        );
        let card = Node::element(
            "linkCard",
            attrs(&[("url", json!("javascript:alert(1)"))]),
            vec![],
        );
        let out = html(&repair(Node::element("doc", Map::new(), vec![card])));
        assert!(
            audit(&out, false).is_ok() && !out.contains("href"),
            "a link card whose URL was refused has no href: {out}"
        );
    }

    // ---- Generated documents round-trip exactly; arbitrary input always yields a valid, bounded document.

    const PAGE: &str = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";
    const PERSON: &str = "019a8f2e-7c1d-7a3b-9c2e-0123456789ac";
    const PIECES: &[&str] = &[
        "a", "Zed", " ", "  ", "\n", "\t", "<", ">", "&", "\"", "'", "é", "🚀", "\u{a0}", "&amp;",
        "<b>x</b>", "--", "x y",
    ];
    const TONES: &[&str] = &[
        "neutral",
        "info",
        "success",
        "warning",
        "error",
        "discovery",
    ];
    const KINDS: &[&str] = &["info", "note", "tip", "warning", "error", "success"];
    const ALIGNS: &[Option<&str>] = &[None, Some("center"), Some("right"), Some("justify")];
    const SOUP: &[&str] = &[
        "<p>",
        "</p>",
        "<div>",
        "</div>",
        "<ul>",
        "</ul>",
        "<ol start=\"4\">",
        "<li>",
        "</li>",
        "<table>",
        "</table>",
        "<tr>",
        "<td colspan=2>",
        "<th>",
        "</td>",
        "<pre>",
        "</pre>",
        "<code>",
        "<b>",
        "</b>",
        "<i>",
        "<a href=\"https://x.io\">",
        "<a href=\"javascript:x\">",
        "</a>",
        "<img src=\"https://x.io/a.png\">",
        "<br>",
        "<svg>",
        "</svg>",
        "<script>",
        "</script>",
        "<style>",
        "x",
        " ",
        "\n",
        "<details><summary>",
        "</details>",
        "<blockquote>",
        "<h2>",
        "<span data-type=\"mention\" data-email=\"a@b.co\">",
        "<div data-type=\"panel\">",
        "<div data-type=\"columns\">",
        "<div data-type=\"column\">",
        "<li data-type=\"taskItem\" data-checked=\"true\">",
        "<ul data-type=\"taskList\">",
        "<figure data-type=\"image\">",
        "<pre data-type=\"diagram\">",
        "<p style=\"mso-list:l0 level3 lfo1\">",
        "<span style=\"mso-list:Ignore\">1.</span>",
        "<span style=\"font-weight:700;white-space:pre-wrap\">",
        "<!--",
        "-->",
        "<![CDATA[",
        "&amp;",
        "&#0;",
        "<template>",
        "</template>",
        "<textarea>",
        "<xmp>",
        "<math>",
        "<caption>",
        "<colgroup><col width=100>",
        "<ul data-type=\"decisionList\"><li data-type=\"decisionItem\">",
        "<plaintext>",
    ];

    fn el(kind: &str, attrs: Value, content: Vec<Node>) -> Node {
        Node::element(
            kind,
            attrs.as_object().cloned().unwrap_or_default(),
            content,
        )
    }

    fn mark(kind: &str, attrs: Value) -> Mark {
        Mark {
            kind: kind.into(),
            attrs: attrs.as_object().cloned().unwrap_or_default(),
        }
    }

    fn text() -> impl Strategy<Value = String> {
        collection::vec(sample::select(PIECES), 1..5).prop_map(|v| v.concat())
    }

    fn marks() -> impl Strategy<Value = Vec<Mark>> {
        let all = vec![
            mark(
                "link",
                json!({"href": "https://example.com/a?b=1&c=\"<2>\""}),
            ),
            mark("bold", json!({})),
            mark("italic", json!({})),
            mark("underline", json!({})),
            mark("strike", json!({})),
            mark("code", json!({})),
            mark("textColor", json!({"color": "red"})),
            mark("highlight", json!({"color": "blue"})),
            mark("subscript", json!({})),
        ];
        sample::subsequence(all, 0..=3)
    }

    fn atom() -> impl Strategy<Value = Node> {
        prop_oneof![
            (text(), any::<bool>(), any::<bool>()).prop_map(|(l, has, person)| el(
                "mention",
                json!({"id": person.then_some(PERSON), "label": has.then_some(l)}),
                vec![]
            )),
            (text(), sample::select(TONES)).prop_map(|(t, tone)| el(
                "status",
                json!({"text": t, "tone": tone}),
                vec![]
            )),
            Just(el("date", json!({"date": "2026-11-13"}), vec![])),
            sample::select(&["🚀", "😀", "é", "▫"][..]).prop_map(|c| el(
                "emoji",
                json!({"char": c, "name": "x"}),
                vec![]
            )),
            Just(el("emoji", json!({"name": "rocket"}), vec![])),
            text().prop_map(|t| el("math", json!({"latex": t}), vec![])),
            Just(el(
                "pageLink",
                json!({"pageId": PAGE, "targetBlockId": "abcdefgh"}),
                vec![]
            )),
            Just(el(
                "entityLink",
                json!({"kind": "procurement.order", "id": "PO-1"}),
                vec![]
            )),
        ]
    }

    fn inline() -> impl Strategy<Value = Node> {
        prop_oneof![
            6 => (text(), marks()).prop_map(|(t, m)| Node::text(&t, m)),
            1 => marks().prop_map(|m| Node { marks: m, ..el("hardBreak", json!({}), vec![]) }),
            2 => (atom(), marks()).prop_map(|(n, m)| Node { marks: m, ..n }),
        ]
    }

    fn paragraph() -> impl Strategy<Value = Node> {
        let content = collection::vec(inline(), 0..5);
        (content, sample::select(ALIGNS), 0..3u8).prop_map(|(c, align, indent)| {
            el(
                "paragraph",
                json!({"textAlign": align, "indent": indent}),
                c,
            )
        })
    }

    fn leaf() -> impl Strategy<Value = Node> {
        prop_oneof![
            4 => paragraph(),
            1 => (collection::vec(inline(), 0..4), 1..=6u8).prop_map(|(c, l)| el("heading", json!({"level": l}), c)),
            1 => (text(), any::<bool>(), 0..3u8, any::<bool>()).prop_map(|(t, l, title, wrap)| code(&t, l, title, wrap)),
            1 => Just(el("horizontalRule", json!({}), vec![])),
            1 => (text(), any::<bool>()).prop_map(|(t, ext)| image(&t, ext)),
            1 => (text(), any::<bool>(), 0..3u8).prop_map(|(t, a, n)| file(&t, a, n)),
            1 => Just(el("linkCard", json!({"url": "https://example.com/x?y=<1>"}), vec![])),
            1 => Just(el("embed", json!({"url": "https://www.youtube.com/watch?v=1", "provider": "youtube", "height": 300}), vec![])),
            1 => Just(el("toc", json!({"minLevel": 2}), vec![])),
            1 => Just(el("include", json!({"pageId": PAGE}), vec![])),
            1 => text().prop_map(|t| el("mathBlock", json!({}), vec![Node::text(&t, vec![])])),
            1 => text().prop_map(|t| el("diagram", json!({}), vec![Node::text(&t, vec![])])),
            1 => collection::vec(collection::vec(inline(), 0..3), 1..3).prop_map(decisions),
        ]
    }

    fn image(t: &str, external: bool) -> Node {
        let attrs = if external {
            json!({"src": "https://x.io/a.png?q=<1>", "alt": t, "caption": t, "width": 480})
        } else {
            json!({"attachmentId": PAGE, "blobId": PAGE, "naturalWidth": 1200, "naturalHeight": 800, "align": "wide", "width": 300})
        };
        el("image", attrs, vec![])
    }

    /// Titles: none, empty (not shown) or text; wrap and line numbers toggle together the other way round.
    fn code(t: &str, language: bool, title: u8, wrap: bool) -> Node {
        let title = [None, Some(""), Some(t)]
            .get(usize::from(title))
            .copied()
            .flatten();
        let attrs = json!({"language": language.then_some("c#"), "title": title, "wrap": wrap, "lineNumbers": !wrap});
        el(
            "codeBlock",
            attrs,
            vec![Node::text(&format!("\n{t}\n"), vec![])],
        )
    }

    /// Names: text, none, or the placeholder the view shows for none.
    fn file(t: &str, attached: bool, name: u8) -> Node {
        let name = [t, "", "Untitled file"]
            .get(usize::from(name))
            .copied()
            .unwrap_or(t);
        el(
            "file",
            json!({"blobId": PAGE, "attachmentId": attached.then_some(PAGE), "name": name, "size": 2048}),
            vec![],
        )
    }

    fn decisions(items: Vec<Vec<Node>>) -> Node {
        el(
            "decisionList",
            json!({}),
            items
                .into_iter()
                .map(|c| el("decisionItem", json!({"state": "undecided"}), c))
                .collect(),
        )
    }

    fn block() -> impl Strategy<Value = Node> {
        leaf().prop_recursive(3, 24, 3, |inner| {
            let blocks = collection::vec(inner, 1..3);
            prop_oneof![
                blocks.clone().prop_map(|b| el("blockquote", json!({}), b)),
                (blocks.clone(), sample::select(KINDS)).prop_map(|(b, k)| el(
                    "panel",
                    json!({"kind": k}),
                    b
                )),
                (blocks.clone(), text()).prop_map(|(b, t)| el("expand", json!({"title": t}), b)),
                (collection::vec(blocks.clone(), 1..3), 0..3u8)
                    .prop_map(|(items, kind)| list(items, kind)),
                collection::vec(collection::vec(blocks, 1..3), 1..3).prop_map(table),
            ]
        })
    }

    fn list(items: Vec<Vec<Node>>, kind: u8) -> Node {
        let (list, item, attrs) = match kind {
            0 => ("bulletList", "listItem", json!({})),
            1 => ("orderedList", "listItem", json!({"start": 0, "type": "a"})),
            _ => ("taskList", "taskItem", json!({"checked": true})),
        };
        let items = items.into_iter().map(|mut b| {
            b.insert(
                0,
                el("paragraph", json!({}), vec![Node::text("item", vec![])]),
            );
            el(item, attrs.clone(), b)
        });
        el(
            list,
            if kind == 1 { attrs.clone() } else { json!({}) },
            items.collect(),
        )
    }

    fn table(rows: Vec<Vec<Vec<Node>>>) -> Node {
        let row = |(r, cells): (usize, Vec<Vec<Node>>)| {
            let cells = cells.into_iter().enumerate().map(|(i, b)| {
            let kind = if r == 0 { "tableHeader" } else { "tableCell" };
            el(kind, json!({"colspan": i + 1, "colwidth": [100 + i], "background": (i == 1).then_some("teal")}), b)
        });
            el("tableRow", json!({}), cells.collect())
        };
        el(
            "table",
            json!({"numbered": true}),
            rows.into_iter().enumerate().map(row).collect(),
        )
    }

    fn columns() -> impl Strategy<Value = Node> {
        collection::vec(collection::vec(paragraph(), 1..3), 2..4).prop_map(|cols| {
            let cols = cols
                .into_iter()
                .map(|c| el("column", json!({"width": 33.3}), c));
            el("columns", json!({}), cols.collect())
        })
    }

    fn doc_blocks() -> impl Strategy<Value = Vec<Node>> {
        (collection::vec(block(), 1..5), option::of(columns())).prop_map(|(mut b, cols)| {
            b.extend(cols);
            b
        })
    }

    proptest! {
        #![proptest_config(ProptestConfig { failure_persistence: None, ..ProptestConfig::with_cases(cases(96)) })]

        #[test]
        fn generated_docs_round_trip(blocks in doc_blocks(), anchors in any::<bool>(), standalone in any::<bool>()) {
            let doc = repair(Node::element("doc", Map::new(), blocks));
            prop_assert!(validate(doc.to_json()).is_ok(), "the generator makes valid docs");
            let out = to_html(&doc, &HtmlOpts { anchors, standalone, ..HtmlOpts::default() });
            prop_assert!(audit(&out, standalone).is_ok(), "{}", out);
            prop_assert_eq!(from_html(&out), doc, "{}", out);
        }
    }

    proptest! {
        #![proptest_config(ProptestConfig { failure_persistence: None, ..ProptestConfig::with_cases(160) })]

        #[test]
        fn any_string_parses_to_a_valid_doc(s in "(?s:.){0,300}") {
            valid(&from_html(&s));
        }

        #[test]
        fn markup_noise_parses_to_a_valid_doc(s in "[<>/a-z =\"'&#;!-]{0,300}") {
            valid(&from_html(&s));
        }

        #[test]
        fn tag_soup_parses_to_a_valid_bounded_doc(tokens in collection::vec(sample::select(SOUP), 0..160)) {
            let doc = valid(&from_html(&tokens.concat()));
            prop_assert!(depth(doc.root()) <= MAX_DEPTH);
            prop_assert!(audit(&html(&doc), false).is_ok());
        }
    }

    // ---- Hostile sizes: linear time, bounded depth, no stack overflow.

    fn hostile(label: &str, input: &str) -> Doc {
        let t = Instant::now();
        let doc = from_html(input);
        let took = t.elapsed();
        assert!(
            took < Duration::from_secs(20),
            "{label}: {took:?} (quadratic?)"
        );
        assert!(
            depth(doc.root()) <= MAX_DEPTH,
            "{label}: depth {}",
            depth(doc.root())
        );
        valid(&doc)
    }

    #[test]
    fn hostile_nesting_is_flattened_fast() {
        let n = 100_000;
        let doc = hostile(
            "divs",
            &format!("{}deep{}", "<div>".repeat(n), "</div>".repeat(n)),
        );
        assert_eq!(sketch(&doc), "paragraph[\"deep\"]");
        let m = 20_000;
        hostile("lists", &format!("{}x", "<ul><li>".repeat(m)));
        let doc = hostile("quotes", &format!("{}q", "<blockquote>".repeat(m)));
        assert_eq!(doc.root().plain_text(), "q");
        hostile("tables", &format!("{}x", "<table><tr><td>".repeat(m / 4)));
        hostile(
            "marks",
            &format!("{}x", "<b><i><a href=\"https://x.io\">".repeat(m)),
        );
    }

    #[test]
    fn hostile_breadth_is_bounded_fast() {
        let m = 20_000;
        hostile(
            "panels",
            &format!("{}x", "<div data-type=\"panel\">".repeat(m)),
        );
        hostile("svg", &"<svg><g>".repeat(m));
        hostile("details", &"<details><summary>s</summary>".repeat(m / 4));
        hostile("unclosed", &"<p>a<li>b<td>c<dt>d".repeat(m / 4));
        hostile(
            "cells",
            &format!("<table><tr>{}</table>", "<td></td>".repeat(5 * m)),
        );
        hostile(
            "atoms",
            &"<span data-type=\"date\" data-date=\"2026-11-13\"></span>".repeat(2 * m),
        );
    }

    #[test]
    fn five_thousand_row_table() {
        let rows = (0..5000).fold(String::new(), |mut out, i| {
            write!(out, "<tr><td>r{i}</td><td>b</td><td>c</td></tr>").unwrap_or_default();
            out
        });
        let input = format!(
            "<table><thead><tr><th>A</th><th>B</th><th>C</th></tr></thead><tbody>{rows}</tbody></table>"
        );
        let doc = hostile("rows", &input);
        let table = &doc.blocks()[0];
        assert_eq!((table.kind.as_str(), table.content.len()), ("table", 5001));
        assert_eq!(table.content[0].content[0].kind, "tableHeader");
        assert_eq!(table.content[5000].content[0].plain_text(), "r4999");
        let t = Instant::now();
        let out = html(&doc);
        assert!(
            t.elapsed() < Duration::from_secs(10) && out.len() < 2_000_000,
            "{:?} {}",
            t.elapsed(),
            out.len()
        );
    }

    #[test]
    fn long_code_with_line_numbers_writes_linearly() {
        let text = "let x = 1; // <b>\n".repeat(20_000);
        let code = el(
            "codeBlock",
            json!({"lineNumbers": true, "wrap": true}),
            vec![Node::text(&text, vec![])],
        );
        let doc = repair(Node::element("doc", Map::new(), vec![code]));
        let t = Instant::now();
        let out = html(&doc);
        assert!(
            t.elapsed() < Duration::from_secs(10) && out.len() < 4 * text.len(),
            "{:?} {}",
            t.elapsed(),
            out.len()
        );
        assert!(
            out.contains("style=\"--os-ln:5\"") && out.matches("<span>").count() == 20_001,
            "one span per line"
        );
        assert_eq!(hostile("own code", &out), doc);
    }

    #[test]
    fn two_megabytes_of_text() {
        let text = "lorem ipsum dolor sit amet ".repeat(80_000);
        let doc = hostile("text", &format!("<p>{text}</p>"));
        assert_eq!(doc.blocks()[0].plain_text(), text.trim_end());
        let doc = hostile(
            "pre",
            &format!("<pre>{}</pre>", "a<b>c</b>\n".repeat(200_000)),
        );
        assert_eq!(doc.blocks()[0].plain_text().len(), 600_000);
    }

    // ---- Pastes from other editors (trimmed from real clipboard HTML).

    const GOOGLE_DOCS: &str = concat!(
        "<meta charset=\"utf-8\"><b style=\"font-weight:normal;\" id=\"docs-internal-guid-4a1b2c3d-7fff-1234-5678-9abc\">",
        "<h1 dir=\"ltr\" style=\"line-height:1.38;margin-top:20pt;\"><span style=\"font-size:20pt;font-family:Arial;",
        "color:#000000;font-weight:400;font-style:normal;text-decoration:none;vertical-align:baseline;white-space:pre;",
        "white-space:pre-wrap;\">Launch plan</span></h1><p dir=\"ltr\" style=\"line-height:1.38;text-align:center;\">",
        "<span style=\"font-weight:700;font-style:normal;white-space:pre-wrap;\">Bold</span><span style=\"font-weight:400;",
        "white-space:pre-wrap;\"> and </span><span style=\"font-weight:400;font-style:italic;white-space:pre-wrap;\">italic",
        "</span><span style=\"font-weight:400;white-space:pre-wrap;\"> with  two spaces, a </span><a href=\"https://example.",
        "com/\" style=\"text-decoration:none;\"><span style=\"color:#1155cc;font-weight:400;text-decoration:underline;",
        "white-space:pre-wrap;\">link</span></a><span style=\"font-weight:400;vertical-align:super;white-space:pre-wrap;\">",
        "2</span></p><br><ul style=\"margin-top:0;padding-inline-start:48px;\"><li dir=\"ltr\" style=\"list-style-type:disc;",
        "\" aria-level=\"1\"><p dir=\"ltr\" role=\"presentation\"><span style=\"font-weight:400;\">First</span></p></li>",
        "<ul><li dir=\"ltr\" style=\"list-style-type:circle;\" aria-level=\"2\"><p dir=\"ltr\" role=\"presentation\"><span>",
        "Nested</span></p></li></ul><li dir=\"ltr\" aria-level=\"1\"><p dir=\"ltr\" role=\"presentation\"><span>Second</span>",
        "</p></li></ul><br><div dir=\"ltr\" style=\"margin-left:0pt;\" align=\"left\"><table style=\"border:none;",
        "border-collapse:collapse;\"><colgroup><col width=\"200\" /><col width=\"120\" /></colgroup><tbody><tr style=\"height:",
        "0pt\"><td style=\"border-left:solid #000000 1pt;\"><p dir=\"ltr\"><span style=\"font-weight:700;\">Name</span></p>",
        "</td><td><p dir=\"ltr\"><span>Qty</span></p></td></tr><tr><td><p dir=\"ltr\"><span>Mirrors</span></p></td><td><p ",
        "dir=\"ltr\"><span>12</span></p></td></tr></tbody></table></div><ul><li role=\"checkbox\" aria-checked=\"true\"><p ",
        "role=\"presentation\"><span>Done item</span></p></li><li role=\"checkbox\" aria-checked=\"false\"><p><span>Open ",
        "item</span></p></li></ul></b><br class=\"Apple-interchange-newline\">",
    );

    #[test]
    fn google_docs_paste() {
        let expected = [
            "heading[\"Launch plan\"]",
            "paragraph{textAlign=center}[\"Bold\"+bold, \" and \", \"italic\"+italic, \" with  two spaces, a \", \"link\"+link(https://example.com/), \"2\"+superscript]",
            "bulletList[listItem[paragraph[\"First\"], bulletList[listItem[paragraph[\"Nested\"]]]], listItem[paragraph[\"Second\"]]]",
            "table[tableRow[tableCell{colwidth=[200]}[paragraph[\"Name\"+bold]], tableCell{colwidth=[120]}[paragraph[\"Qty\"]]], tableRow[tableCell{colwidth=[200]}[paragraph[\"Mirrors\"]], tableCell{colwidth=[120]}[paragraph[\"12\"]]]]",
            "taskList[taskItem{checked=true}[paragraph[\"Done item\"]], taskItem[paragraph[\"Open item\"]]]",
        ];
        assert_eq!(
            sketch(&valid(&from_html(GOOGLE_DOCS))),
            expected.join(" | ")
        );
    }

    const WORD: &str = concat!(
        "<html xmlns:o=\"urn:schemas-microsoft-com:office:office\"><head><meta name=Generator content=\"Microsoft Word 15\">",
        "<style><!-- p.MsoNormal {margin:0in;} --></style><!--[if gte mso 9]><xml><o:OfficeDocumentSettings>",
        "</o:OfficeDocumentSettings></xml><![endif]--></head><body lang=EN-US><!--StartFragment--><p class=MsoNormal><b>",
        "<span style='font-size:14.0pt'>Status report</span></b><o:p></o:p></p><p class=MsoNormal>Plain <i>italic</i> and ",
        "<u>underlined</u>\ntext.<o:p></o:p></p><p class=MsoListParagraphCxSpFirst style='text-indent:-.25in;mso-list:l0 ",
        "level1 lfo1'><![if !supportLists]><span style='font-family:Symbol'><span style='mso-list:Ignore'>·<span ",
        "style='font:7.0pt \"Times New Roman\"'>&nbsp;&nbsp;&nbsp; </span></span></span><![endif]>Bullet one<o:p></o:p></p>",
        "<p class=MsoListParagraphCxSpMiddle style='margin-left:1.0in;mso-list:l0 level2 lfo1'><![if !supportLists]><span ",
        "style='font-family:\"Courier New\"'><span style='mso-list:Ignore'>o<span>&nbsp;&nbsp; </span></span></span>",
        "<![endif]>Sub bullet<o:p></o:p></p><p class=MsoListParagraphCxSpLast style='mso-list:l0 level1 lfo1'><![if ",
        "!supportLists]><span style='mso-list:Ignore'>·<span>&nbsp; </span></span><![endif]>Bullet two<o:p></o:p></p>",
        "<p class=MsoNormal><o:p>&nbsp;</o:p></p><p class=MsoListParagraph style='mso-list:l1 level1 lfo2'><![if ",
        "!supportLists]><span style='mso-list:Ignore'>1.<span>&nbsp; </span></span><![endif]>Step one<o:p></o:p></p><p ",
        "class=MsoListParagraph style='mso-list:l1 level1 lfo2'><![if !supportLists]><span style='mso-list:Ignore'>2.<span>",
        "&nbsp; </span></span><![endif]>Step <span style='mso-bidi-font-weight:bold'>two</span><o:p></o:p></p>",
        "<table class=MsoTableGrid border=1 cellspacing=0 cellpadding=0><tr><td width=312 valign=top style='width:233.75pt'>",
        "<p class=MsoNormal>Cell<o:p></o:p></p></td></tr></table><!--EndFragment--></body></html>",
    );

    #[test]
    fn word_paste() {
        let expected = [
            "paragraph[\"Status report\"+bold]",
            "paragraph[\"Plain \", \"italic\"+italic, \" and \", \"underlined\"+underline, \" text.\"]",
            "bulletList[listItem[paragraph[\"Bullet one\"], bulletList[listItem[paragraph[\"Sub bullet\"]]]], listItem[paragraph[\"Bullet two\"]]]",
            "paragraph[\"\\u{a0}\"]",
            "orderedList[listItem[paragraph[\"Step one\"]], listItem[paragraph[\"Step two\"]]]",
            "table[tableRow[tableCell{colwidth=[312]}[paragraph[\"Cell\"]]]]",
        ];
        assert_eq!(sketch(&valid(&from_html(WORD))), expected.join(" | "));
    }

    const CONFLUENCE: &str = concat!(
        "<div id=\"main-content\" class=\"wiki-content group\">\n<h1 id=\"Runbook-Overview\">Overview</h1>\n<p>See <a ",
        "href=\"https://example.atlassian.net/wiki/x\" class=\"external-link\" rel=\"nofollow\">the wiki</a> and ask <a ",
        "class=\"confluence-userlink user-mention\" data-username=\"jdoe\" href=\"/display/~jdoe\">John Doe</a>.</p>\n",
        "<div class=\"confluence-information-macro confluence-information-macro-warning\"><span class=\"aui-icon ",
        "aui-icon-small aui-iconfont-error confluence-information-macro-icon\"></span><div class=\"confluence-information-",
        "macro-body\"><p>Do not restart during a charge cycle.</p></div></div>\n<div class=\"code panel pdl\" style=\"",
        "border-width: 1px;\"><div class=\"codeContent panelContent pdl\">\n<pre class=\"syntaxhighlighter-pre\" ",
        "data-syntaxhighlighter-params=\"brush: bash; gutter: false; theme: Confluence\">systemctl restart site-controller\n",
        "journalctl -u site-controller</pre>\n</div></div>\n<div class=\"expand-container\"><div class=\"expand-control\">",
        "<span class=\"expand-control-icon icon\">&nbsp;</span><span class=\"expand-control-text\">Show details</span></div>",
        "<div class=\"expand-content expand-hidden\"><p>Hidden steps</p></div></div>\n<p>State: <span class=\"status-macro ",
        "aui-lozenge aui-lozenge-subtle aui-lozenge-success\">DONE</span></p>\n<ul class=\"inline-task-list\" ",
        "data-inline-tasks-content-id=\"42\"><li data-inline-task-id=\"1\" class=\"checked\">Ship it</li><li ",
        "data-inline-task-id=\"2\">Announce</li></ul>\n<div class=\"table-wrap\"><table class=\"confluenceTable\"><colgroup>",
        "<col style=\"width: 120.0px;\"/><col style=\"width: 240.0px;\"/></colgroup><tbody><tr><th class=\"confluenceTh\">",
        "<p>Site</p></th><th class=\"confluenceTh\"><p>State</p></th></tr><tr><td class=\"confluenceTd highlight-green\" ",
        "data-highlight-colour=\"green\"><p>Phoenix</p></td><td class=\"confluenceTd\"><p>OK</p></td></tr></tbody></table>",
        "</div>\n<div class=\"toc-macro client-side-toc-macro\" data-headerelements=\"H1,H2,H3\"><ul><li><a href=\"#x\">",
        "Overview</a></li></ul></div>\n<p><img class=\"emoticon emoticon-tick\" data-emoji-shortname=\":white_check_mark:\" ",
        "data-emoji-fallback=\"✅\" src=\"/images/icons/emoticons/check.svg\" alt=\"(tick)\"> checked</p>\n</div>",
    );

    #[test]
    fn confluence_export_view_paste() {
        let expected = [
            "heading[\"Overview\"]",
            // A same-origin path is a link like in the editor's paste (`url_allowed`, relative); Confluence's own
            // importer (`from_confluence_storage`) knows such paths point into Confluence and keeps the text only.
            "paragraph[\"See \", \"the wiki\"+link(https://example.atlassian.net/wiki/x), \" and ask \", \"John Doe\"+link(/display/~jdoe), \".\"]",
            "panel{kind=warning}[paragraph[\"Do not restart during a charge cycle.\"]]",
            "codeBlock{language=bash}[\"systemctl restart site-controller\\njournalctl -u site-controller\"]",
            "expand{title=Show details}[paragraph[\"Hidden steps\"]]",
            "paragraph[\"State: \", status{text=DONE,tone=success}]",
            "taskList[taskItem{checked=true}[paragraph[\"Ship it\"]], taskItem[paragraph[\"Announce\"]]]",
            "table[tableRow[tableHeader{colwidth=[120]}[paragraph[\"Site\"]], tableHeader{colwidth=[240]}[paragraph[\"State\"]]], tableRow[tableCell{background=green,colwidth=[120]}[paragraph[\"Phoenix\"]], tableCell{colwidth=[240]}[paragraph[\"OK\"]]]]",
            "toc",
            "paragraph[emoji{char=✅,name=white_check_mark}, \" checked\"]",
        ];
        assert_eq!(sketch(&valid(&from_html(CONFLUENCE))), expected.join(" | "));
    }

    #[test]
    fn slack_github_and_web_pastes() {
        let slack = concat!(
            "<meta charset='utf-8'><b data-stringify-type=\"bold\">Deploy</b><span> is done. Run </span><code ",
            "data-stringify-type=\"code\" class=\"c-mrkdwn__code\">make check</code><span data-stringify-type=",
            "\"paragraph-break\" class=\"c-mrkdwn__br\"></span><span>See </span><a target=\"_blank\" class=\"c-link\" ",
            "href=\"https://ci.example/run/1\" rel=\"noopener noreferrer\">the run</a><blockquote type=\"cite\" ",
            "class=\"c-mrkdwn__quote\">Quoted line</blockquote><pre class=\"c-mrkdwn__pre\">cargo test</pre>",
        );
        let github = "<ul class=\"contains-task-list\"><li class=\"task-list-item\"><input type=\"checkbox\" disabled checked> Done</li>\n<li class=\"task-list-item\"><input type=\"checkbox\" disabled> Todo</li></ul>";
        let web = concat!(
            "<!doctype html><html><head><title>T</title><style>p{}</style><script>x()</script></head><body><nav><a ",
            "href=\"/\">Home</a></nav><article><h2>Title</h2><p>Text with <em>emphasis</em><br>\n and a break.</p><form>",
            "<input name=q><button>Go</button><select><option>A</option></select></form><figure><img src=\"https://cdn.",
            "example/a.jpg\" alt=\"Alt text\" width=\"640\"><figcaption>  A   caption </figcaption></figure><dl><dt>Term</dt>",
            "<dd>Definition</dd></dl><p>a&nbsp;b</p><video src=\"https://x.io/v.mp4\">no video</video></article></body></html>",
        );
        let cases = [
            (
                slack,
                "paragraph[\"Deploy\"+bold, \" is done. Run \", \"make check\"+code] | paragraph[\"See \", \"the run\"+link(https://ci.example/run/1)] | blockquote[paragraph[\"Quoted line\"]] | codeBlock[\"cargo test\"]",
            ),
            (
                github,
                "taskList[taskItem{checked=true}[paragraph[\"Done\"]], taskItem[paragraph[\"Todo\"]]]",
            ),
            (
                web,
                "paragraph[\"Home\"+link(/)] | heading{level=2}[\"Title\"] | paragraph[\"Text with \", \"emphasis\"+italic, hardBreak, \"and a break.\"] | image{alt=Alt text,caption=A caption,src=https://cdn.example/a.jpg,width=640} | paragraph[\"Term\"] | paragraph[\"Definition\"] | paragraph[\"a\\u{a0}b\"]",
            ),
        ];
        for (input, expected) in cases {
            assert_eq!(sketch(&valid(&from_html(input))), expected);
        }
    }

    #[test]
    fn tiptap_markup_reads_like_ours() {
        let input = concat!(
            "<ul data-type=\"taskList\"><li data-checked=\"true\" data-type=\"taskItem\"><label><input type=\"checkbox\" ",
            "checked=\"checked\"><span></span></label><div><p>Done</p></div></li></ul><p>Hi <span data-type=\"mention\" ",
            "data-id=\"0190a8f2-7c1d-7a3b-9c2e-0123456789ab\" data-email=\"a@example.com\" data-label=\"Ann\">@Ann</span> ",
            "<span data-type=\"emoji\" ",
            "data-name=\"rocket\">🚀</span></p><pre><code class=\"language-rust\">fn x() {}</code></pre><table><tbody><tr>",
            "<th colspan=\"2\" data-colwidth=\"100,200\"><p>H</p></th></tr></tbody></table>",
        );
        let expected = concat!(
            "taskList[taskItem{checked=true}[paragraph[\"Done\"]]] | paragraph[\"Hi \", mention{email=a@example.com,",
            "id=0190a8f2-7c1d-7a3b-9c2e-0123456789ab,label=Ann}, \" \", emoji{char=🚀,name=rocket}] | ",
            "codeBlock{language=rust}[\"fn x() {}\"] | table[tableRow[",
            "tableHeader{colspan=2,colwidth=[100,200]}[paragraph[\"H\"]]]]",
        );
        assert_eq!(sketch(&valid(&from_html(input))), expected);
        let unresolved = "<span data-type=\"mention\" data-label=\"Ann\">@Ann</span>";
        assert_eq!(
            sketch(&valid(&from_html(unresolved))),
            "paragraph[mention{label=Ann}]",
            "label only: unresolved"
        );
    }

    #[test]
    fn whitespace_collapses_like_a_browser_except_in_pre_and_pre_wrap() {
        let cases = [
            (
                "<p>  a \n\t b  <b> c </b> d </p>",
                "paragraph[\"a b \", \"c \"+bold, \"d\"]",
            ),
            ("<p>a<br>  b</p>", "paragraph[\"a\", hardBreak, \"b\"]"),
            ("<p>a<br></p><p><br></p>", "paragraph[\"a\"] | paragraph"),
            (
                "<pre>\n  two\n   lines </pre>",
                "codeBlock[\"  two\\n   lines \"]",
            ),
            (
                "<p><span style=\"white-space:pre-wrap\">  kept  <i style=\"white-space:normal\">  folded</i></span></p>",
                "paragraph[\"  kept  \", \"folded\"+italic]",
            ),
            (
                "<div>loose <i>text</i></div>\n\n<div> </div>",
                "paragraph[\"loose \", \"text\"+italic]",
            ),
        ];
        for (input, expected) in cases {
            assert_eq!(sketch(&valid(&from_html(input))), expected, "{input:?}");
        }
    }

    /// Everything `from_html` loses on purpose.
    #[test]
    fn lossy_cases_are_pinned() {
        let word_from_three =
            "<p style='mso-list:l0 level1 lfo1'><span style='mso-list:Ignore'>3.</span>Third</p>";
        let cases = [
            (
                "<p style=\"color:#c00;font-family:Comic Sans;font-size:30px\"><font color=red>styled</font></p>",
                "paragraph[\"styled\"]",
            ),
            (
                "<p>a<img src=\"data:image/png;base64,iVBORw0KGgo=\">b<img src=\"/rel.png\" alt=\"rel\"><img src=\"blob:x\"></p>",
                "paragraph[\"aImage (link removed)brelImage (link removed)\"]",
            ),
            (
                "<span data-type=\"entityLink\" data-label=\"@Ann\">@Ann</span>",
                "paragraph[\"@Ann\"]",
            ),
            ("<pre>a\r\nb\rc</pre>", "codeBlock[\"a\\nb\\nc\"]"),
            ("<p>a\u{0}b</p>", "paragraph[\"ab\"]"),
            (
                "<span data-type=\"emoji\" data-name=\"rocket\">:rocket:</span>",
                "paragraph[emoji{name=rocket}]",
            ),
            (
                word_from_three,
                "orderedList[listItem[paragraph[\"Third\"]]]",
            ),
            (
                "<table><tr></tr><tr><td>x</td></tr></table>",
                "table[tableRow[tableCell[paragraph[\"x\"]]]]",
            ),
            (
                "<div data-type=\"columns\"><div data-type=\"column\">only one</div></div>",
                "paragraph[\"only one\"]",
            ),
            (
                "<ul><li><h3>Title</h3></li></ul>",
                "bulletList[listItem[paragraph, heading{level=3}[\"Title\"]]]",
            ),
            (
                "<a href=\"https://x.io\"><table><tr><td>t</td></tr></table></a>",
                "table[tableRow[tableCell[paragraph[\"t\"+link(https://x.io)]]]]",
            ),
        ];
        for (input, expected) in cases {
            assert_eq!(sketch(&valid(&from_html(input))), expected, "{input:?}");
        }
        let deep = format!(
            "{}deep text{}",
            "<blockquote>".repeat(60),
            "</blockquote>".repeat(60)
        );
        let doc = valid(&from_html(&deep));
        assert!(
            depth(doc.root()) <= MAX_DEPTH && doc.root().plain_text() == "deep text",
            "nesting flattens, text stays"
        );
    }

    #[test]
    fn options_resolve_links_and_wrap_the_page() {
        let doc = fixture();
        let opts = HtmlOpts {
            anchors: true,
            standalone: true,
            title: Some("<Plan>".into()),
            base_url: Some("https://omz.example.com/".into()),
            attachment_url: Some("https://files.example/a/{id}".into()),
            page_title: Some(Arc::new(|id: &str| {
                id.ends_with("ab").then(|| "Q3 \"plan\"".to_string())
            })),
            image_proxy: None,
            entity_url: Some(Arc::new(|k: &str, i: &str| {
                Some(format!("https://omz.example.com/e/{k}/{i}"))
            })),
            ..HtmlOpts::default()
        };
        let out = to_html(&doc, &opts);
        audit(&out, true).unwrap_or_else(|e| panic!("{e}"));
        for needle in [
            "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">",
            "<title>&lt;Plan&gt;</title>",
            "Content-Security-Policy",
            "<a href=\"https://omz.example.com/d/019a8f2e-7c1d-7a3b-9c2e-0123456789ab#b-h1aaaaaaaa\"><span class=\"os-pagelink-icon\" aria-hidden=\"true\"></span><span class=\"os-pagelink-title\">Q3 &quot;plan&quot;</span></a>",
            "<a href=\"https://omz.example.com/d/019a8f2e-7c1d-7a3b-9c2e-0123456789ab#b-pn1aaaaaaa\">Q3 &quot;plan&quot;</a><span class=\"os-include-part\">one block</span>",
            "<img src=\"https://files.example/a/019a8f2e-7c1d-7a3b-9c2e-0123456789ad\" alt=\"A chart\" width=\"1200\" height=\"800\" style=\"aspect-ratio:1200 / 800\" loading=\"lazy\" decoding=\"async\">",
            "<a class=\"os-file-action\" href=\"https://files.example/a/019a8f2e-7c1d-7a3b-9c2e-0123456789af\" download=\"spec.pdf\"",
            "<a href=\"https://omz.example.com/e/procurement.order/PO-1042\">",
            "<div class=\"os-expand is-open\" data-block-id=\"ex1aaaaaaa\" id=\"b-ex1aaaaaaa\"><div class=\"os-expand-head\"><button type=\"button\" class=\"os-expand-toggle\" aria-expanded=\"true\" aria-label=\"Collapse\"></button>",
            "<div class=\"os-expand-body\"><div><p",
        ] {
            assert!(out.contains(needle), "missing {needle}");
        }
        assert_eq!(out.matches("<style>").count(), 1);
        let back = without_lossy(from_html(&out).to_json(), FIXTURE_LOSSY);
        assert_eq!(
            back,
            without_lossy(doc.to_json(), FIXTURE_LOSSY),
            "hooks change hrefs, never the document"
        );
        let ext = from_html("<img src=\"https://x.io/a.png\">");
        let local = to_html(&ext, &HtmlOpts::default());
        let pending = "<div class=\"os-image-missing is-pending\" role=\"img\" aria-label=\"Image from x.io\"><span class=\"os-image-host\">x.io</span><a href=\"https://x.io/a.png\" rel=\"noopener noreferrer nofollow\" target=\"_blank\">Open original</a></div>";
        assert!(
            local.contains(pending) && !local.contains("<img"),
            "never a third-party <img>: {local}"
        );
        assert_eq!(from_html(&local), ext, "the pending box reads back");
        let http = from_html("<img src=\"http://x.io/a.png\">");
        let out = to_html(&http, &HtmlOpts::default());
        assert!(
            out.contains("os-image-missing") && !out.contains("<img"),
            "http images are not loaded: {out}"
        );
        assert_eq!(from_html(&out), http, "but their source is kept");
        let proxied = HtmlOpts {
            image_proxy: Some(Arc::new(|u: &str| {
                Some(format!("/api/v1/unfurl/image?u={u}"))
            })),
            ..HtmlOpts::default()
        };
        let out = to_html(&ext, &proxied);
        assert!(
            out.contains("src=\"/api/v1/unfurl/image?u=https://x.io/a.png\""),
            "{out}"
        );
        assert_eq!(from_html(&out), ext);
    }

    #[test]
    fn hostile_options_are_refused_and_the_sheet_is_neutral() {
        let evil = HtmlOpts {
            standalone: true,
            title: Some("</title><script>alert(1)</script>".into()),
            base_url: Some("javascript:alert(1)//".into()),
            attachment_url: Some("javascript:alert('{id}')".into()),
            page_title: Some(Arc::new(|_: &str| {
                Some("<img src=x onerror=alert(1)>".into())
            })),
            image_proxy: Some(Arc::new(|_: &str| {
                Some("data:image/svg+xml,<svg onload=alert(1)>".into())
            })),
            entity_url: Some(Arc::new(|_: &str, _: &str| Some("//evil.example".into()))),
            ..HtmlOpts::default()
        };
        let mut doc = fixture().to_json();
        doc["content"][9]["attrs"] = json!({"src": "https://x.io/a.png", "alt": "x"});
        let doc = validate(doc).unwrap_or_else(|e| panic!("{e}"));
        let out = to_html(&doc, &evil);
        audit(&out, true).unwrap_or_else(|e| panic!("{e}\n{out}"));
        assert!(
            !out.contains("javascript:") && !out.contains("data:image"),
            "{out}"
        );
        let css = out
            .split("<style>")
            .nth(1)
            .and_then(|s| s.split("</style>").next())
            .unwrap_or_default();
        let borders =
            regex::Regex::new(r"border(-[a-z]+)?:([^;}]*)").unwrap_or_else(|e| panic!("{e}"));
        for c in borders.captures_iter(css) {
            let (side, value) = (
                c.get(1).map_or("", |m| m.as_str()),
                c.get(2).map_or("", |m| m.as_str()),
            );
            let neutral = matches!(side, "-collapse" | "-radius")
                || value == "0"
                || value.ends_with("solid #d6d6d6");
            assert!(
                neutral && !matches!(side, "-left" | "-right"),
                "border{side}:{value} is not a neutral hairline"
            );
        }
    }

    #[test]
    fn emoji_characters_always_survive_a_read_back() {
        let emoji = |attrs: Value| el("emoji", attrs, vec![]);
        let cases = [
            emoji(json!({"char": "▫", "name": "white_small_square"})),
            emoji(json!({"char": "▫"})),
            emoji(json!({"char": ":rocket:", "name": "rocket"})),
            emoji(json!({"name": "rocket"})),
            emoji(json!({"char": "🚀", "name": "rocket"})),
        ];
        for e in cases {
            let para = el(
                "paragraph",
                json!({"blockId": "pemoji0001"}),
                vec![e.clone()],
            );
            let doc = valid(&repair(el("doc", json!({}), vec![para])));
            for opts in [
                HtmlOpts::default(),
                HtmlOpts {
                    standalone: true,
                    ..HtmlOpts::default()
                },
            ] {
                let back = valid(&from_html(&to_html(&doc, &opts)));
                assert_eq!(
                    back.blocks()[0].content,
                    doc.blocks()[0].content,
                    "{e:?} via {opts:?}"
                );
            }
        }
        let pasted = from_html(
            "<p><span class=\"os-emoji\" role=\"img\" aria-label=\"white_small_square\">▫</span></p>",
        );
        assert_eq!(
            sketch(&valid(&pasted)),
            "paragraph[emoji{char=▫,name=white_small_square}]"
        );
    }

    const UNKNOWN_SPAN: &str = "<span class=\"os-unknown\">Content this version cannot show</span>";

    /// The render markers (`.os-unknown` placeholders, the `.os-cut` line) stand for content kept in Yjs: a write-back
    /// of rendered HTML reads them as nothing, wherever they sit.
    #[test]
    fn render_markers_read_as_nothing() {
        let unknown = "<div class=\"os-unknown\">Content this version cannot show</div>";
        let cut = "<div class=\"os-cut\">The page continues beyond the server's read limits</div>";
        let cases = [
            (unknown.to_string(), "paragraph"),
            (cut.to_string(), "paragraph"),
            (
                format!("<p>a</p>{unknown}<p>b</p>{cut}"),
                "paragraph[\"a\"] | paragraph[\"b\"]",
            ),
            (
                format!("<p>before {UNKNOWN_SPAN}after</p>"),
                "paragraph[\"before after\"]",
            ),
            (
                format!("<p><strong>x{UNKNOWN_SPAN}</strong>y</p>"),
                "paragraph[\"x\"+bold, \"y\"]",
            ),
            (
                format!("<ul><li><p>item</p>{unknown}</li></ul>"),
                "bulletList[listItem[paragraph[\"item\"]]]",
            ),
            (
                format!("<table><tr><td>{unknown}</td></tr></table>"),
                "table[tableRow[tableCell[paragraph]]]",
            ),
            (
                format!("<p>t</p><span class=\"os-cut x\">{UNKNOWN_SPAN}</span>"),
                "paragraph[\"t\"]",
            ),
        ];
        for (input, expected) in cases {
            let doc = valid(&from_html(&input));
            assert_eq!(sketch(&doc), expected, "{input}");
            assert!(
                !to_text_of(&doc).contains("cannot show")
                    && !to_text_of(&doc).contains("continues"),
                "{input}"
            );
        }
    }

    fn to_text_of(doc: &Doc) -> String {
        doc.root().plain_text()
    }

    /// Marker text a person typed is content: escaped in a paragraph, or inside code (block or inline), it round-trips.
    #[test]
    fn typed_marker_text_is_literal() {
        let typed = [
            "<!-- os-unknown -->",
            UNKNOWN_SPAN,
            "<div class=\"os-cut\">x</div>",
            "Content this version cannot show",
        ];
        for t in typed {
            let para = el(
                "paragraph",
                json!({"blockId": "ptyped0001"}),
                vec![Node::text(t, vec![])],
            );
            let code_mark = vec![mark("code", json!({}))];
            let inline = el(
                "paragraph",
                json!({"blockId": "ptyped0002"}),
                vec![Node::text(t, code_mark)],
            );
            let block = el(
                "codeBlock",
                json!({"blockId": "ctyped0001"}),
                vec![Node::text(t, vec![])],
            );
            let doc = valid(&repair(el("doc", json!({}), vec![para, inline, block])));
            for opts in [
                HtmlOpts::default(),
                HtmlOpts {
                    standalone: true,
                    ..HtmlOpts::default()
                },
            ] {
                assert_eq!(from_html(&to_html(&doc, &opts)), doc, "{t:?} via {opts:?}");
            }
        }
        let raw = format!("<pre>{UNKNOWN_SPAN}</pre><p><code>{UNKNOWN_SPAN}</code></p>");
        let expected = "codeBlock[\"Content this version cannot show\"] | paragraph[\"Content this version cannot show\"+code]";
        assert_eq!(
            sketch(&valid(&from_html(&raw))),
            expected,
            "real marker elements inside code are code text"
        );
    }
}
