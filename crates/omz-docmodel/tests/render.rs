//! Pages rendered from Yjs with markers (`render_page`): the editor's placeholder for unknown content (golden
//! `unknown-node.canonical.html`), nothing of that content in any format, and a marker where the read stopped.
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
#[cfg(test)]
#[path = "render/canon.rs"]
mod canon;
#[cfg(test)]
#[path = "render/cut.rs"]
mod cut;
#[cfg(test)]
#[path = "render/plant.rs"]
mod plant;

use canon::canonical;
use omz_docmodel::{
    Doc, FRAGMENT, HtmlOpts, MarkdownOpts, from_html, from_markdown, read_full, read_y,
    render_html, render_markdown, render_page, render_text, to_html, to_markdown_with, to_text,
    validate, write_y,
};
use serde_json::{Value, json};
use yrs::{Doc as YDoc, Transact, XmlFragmentRef};

#[cfg(test)]
fn para(id: &str, content: Value) -> Value {
    json!({"type": "paragraph", "attrs": {"blockId": id}, "content": content})
}

#[cfg(test)]
mod tests {
    use super::*;

    const UNKNOWN: &str = include_str!("../../../contract/docs/schema/fixtures/unknown-node.json");
    const GOLDEN: &str =
        include_str!("../../../contract/docs/schema/fixtures/unknown-node.canonical.html");
    const EVERY: &str = include_str!("../../../contract/docs/schema/fixtures/every-node.json");

    const PLACEHOLDER: &str = "Content this version cannot show";
    const MD_UNKNOWN: &str = "<!-- os-unknown -->";
    const SECRETS: &[&str] = &[
        "must-not-leak",
        "hidden inner text",
        "future",
        "unk1aaaaaa",
        "unk2aaaaaa",
        "unk3aaaaaa",
        "unk9aaaaaa",
        "secret",
        "os-render",
        "\u{e000}",
    ];

    fn parse(src: &str) -> Value {
        serde_json::from_str(src).unwrap_or_else(|e| panic!("fixture: {e}"))
    }

    fn unknown_page() -> (YDoc, XmlFragmentRef) {
        plant::page(&parse(UNKNOWN))
    }

    /// Every format of a render read, with and without ids and anchors.
    fn outputs(y: &YDoc, f: &XmlFragmentRef) -> Vec<String> {
        let page = render_page(&y.transact(), f);
        let ids = MarkdownOpts {
            block_ids: true,
            ..MarkdownOpts::default()
        };
        let anchors = HtmlOpts {
            anchors: true,
            standalone: true,
            ..HtmlOpts::default()
        };
        let html = [page.html(&HtmlOpts::default()), page.html(&anchors)];
        let md = [page.markdown(&MarkdownOpts::default()), page.markdown(&ids)];
        html.into_iter().chain(md).chain([page.text()]).collect()
    }

    fn assert_no_leak(out: &str) {
        for secret in SECRETS {
            assert!(!out.contains(secret), "{secret:?} leaked into:\n{out}");
        }
    }

    /// `want` appear in `s` in this order.
    fn assert_in_order(s: &str, want: &[&str]) {
        let mut at = 0;
        for w in want {
            let found = s.get(at..).and_then(|rest| rest.find(w));
            let Some(i) = found else {
                panic!("{w:?} missing after byte {at} in:\n{s}")
            };
            at += i + w.len();
        }
    }

    #[test]
    fn unknown_nodes_render_as_the_canonical_golden() {
        let (y, f) = unknown_page();
        let html = render_html(&y.transact(), &f, &HtmlOpts::default());
        assert_eq!(canonical(&html), canonical(GOLDEN.trim_end()));
    }

    #[test]
    fn nothing_of_an_unknown_node_leaks_into_any_format() {
        let (y, f) = unknown_page();
        for out in &outputs(&y, &f) {
            assert_no_leak(out);
        }
        let text = render_text(&y.transact(), &f);
        assert!(
            !text.contains(PLACEHOLDER),
            "search text never holds the placeholder"
        );
        assert_eq!(
            text,
            "Unknown content\nitem\nHead\nOther\ncell\nbefore  after\nplain marked and bold"
        );
        let page = render_page(&y.transact(), &f);
        let read = read_full(&y.transact(), &f);
        assert_eq!(
            page.damage, read.damage,
            "the render read reports what read_full does"
        );
        assert_eq!(page.damage.unknown.len(), 4);
        let holders: Vec<(&str, &str)> = page
            .damage
            .holders
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let want = [
            ("futureInline@4.1", "up5aaaaaaa"),
            ("unk2aaaaaa", "uli1aaaaaa"),
            ("unk3aaaaaa", "utb1aaaaaa"),
        ];
        assert_eq!(
            holders, want,
            "nearest readable holder per unknown handle; none for the page itself"
        );
        assert!(!page.was_cut() && !read.was_cut() && page.damage.cut.is_none());
    }

    #[test]
    fn markers_stand_where_the_unknown_content_is() {
        let (y, f) = unknown_page();
        let md = render_markdown(&y.transact(), &f, &MarkdownOpts::default());
        assert_eq!(md.matches(MD_UNKNOWN).count(), 4, "{md}");
        let order = [
            "# Unknown content",
            MD_UNKNOWN,
            "- item",
            MD_UNKNOWN,
            "Head",
            "cell",
            MD_UNKNOWN,
        ];
        assert_in_order(&md, &order);
        assert_in_order(
            &md,
            &[
                "before <!-- os-unknown --> after",
                "plain marked and **bold**",
            ],
        );
        let html = render_html(&y.transact(), &f, &HtmlOpts::default());
        let div = format!("<div class=\"os-unknown\">{PLACEHOLDER}</div>");
        let span = format!("<span class=\"os-unknown\">{PLACEHOLDER}</span>");
        assert_in_order(
            &html,
            &["Unknown content</h1>", &div, "item</p>", &div, "</li></ul>"],
        );
        assert_in_order(
            &html,
            &[
                "cell</p></td><td>",
                &div,
                "</td></tr>",
                &format!("before {span} after</p>"),
            ],
        );
    }

    fn future_inline() -> Value {
        json!({"type": "futureInline", "attrs": {"secret": "must-not-leak"}})
    }

    fn text(t: &str) -> Value {
        json!({"type": "text", "text": t})
    }

    /// An inline marker opening a line would start an HTML block: a carrier goes before it, or it joins the line before.
    #[test]
    fn an_inline_marker_never_opens_a_markdown_line() {
        let item = json!({"type": "listItem", "attrs": {"blockId": "li1aaaaaaa"},
        "content": [para("pitem00001", json!([future_inline(), text("x")]))]});
        let doc = json!({"type": "doc", "content": [
            para("pstart0001", json!([future_inline(), text(" after")])),
            para("pbreak0001", json!([text("a"), {"type": "hardBreak"}, future_inline(), text("b")])),
            {"type": "bulletList", "attrs": {"blockId": "ul1aaaaaaa"}, "content": [item]},
            {"type": "blockquote", "attrs": {"blockId": "bq1aaaaaaa"}, "content": [para("pquote0001", json!([future_inline()]))]},
        ]});
        let (y, f) = plant::page(&doc);
        let md = render_markdown(&y.transact(), &f, &MarkdownOpts::default());
        let lines: Vec<&str> = md.lines().filter(|l| !l.is_empty()).collect();
        let noop = "<!-- indent=0 -->";
        let want = [
            format!("{noop} {MD_UNKNOWN} after"),
            format!("a<br>{MD_UNKNOWN}b"),
            format!("- {noop} {MD_UNKNOWN}x"),
            format!("> {noop} {MD_UNKNOWN}"),
        ];
        assert_eq!(
            lines,
            want.iter().map(String::as_str).collect::<Vec<_>>(),
            "{md}"
        );
        let back = from_markdown(&md);
        let texts: Vec<String> = back
            .blocks()
            .iter()
            .map(|b| b.plain_text().replace(MD_UNKNOWN, ""))
            .collect();
        assert_eq!(
            texts,
            [" after", "ab", "x", ""],
            "every marker stays in its block: {:?}",
            back.to_json()
        );
    }

    /// A page written as a valid document renders exactly like the plain writers on `read_y`.
    #[test]
    fn a_page_read_whole_renders_like_the_plain_writers() {
        let doc = validate(parse(EVERY)).unwrap_or_else(|e| panic!("{e}"));
        let y = YDoc::new();
        let f = y.get_or_insert_xml_fragment(FRAGMENT);
        write_y(&mut y.transact_mut(), &f, &doc);
        let page = render_page(&y.transact(), &f);
        let read = read_y(&y.transact(), &f);
        assert!(
            !page.was_cut() && page.damage.cut.is_none() && !read_full(&y.transact(), &f).was_cut()
        );
        for opts in [
            HtmlOpts::default(),
            HtmlOpts {
                anchors: true,
                standalone: true,
                ..HtmlOpts::default()
            },
        ] {
            assert_eq!(page.html(&opts), to_html(&read, &opts));
        }
        for block_ids in [false, true] {
            let opts = MarkdownOpts {
                block_ids,
                ..MarkdownOpts::default()
            };
            assert_eq!(page.markdown(&opts), to_markdown_with(&read, &opts));
        }
        assert_eq!(page.text(), to_text(&read));
    }

    /// One future block (or inline node) directly in `container`, for every kind of container.
    fn in_container(container: &str) -> Value {
        let future = json!({"type": "futureBlock", "attrs": {"blockId": "unk9aaaaaa", "secret": "must-not-leak"},
        "content": [para("hiddenpara", json!([text("hidden inner text")]))]});
        let holder = json!({"type": container, "content": [future, future_inline()]});
        json!({"type": "doc", "content": [para("before0001", json!([text("before")])), holder]})
    }

    const CONTAINERS: &[&str] = &[
        "paragraph",
        "heading",
        "codeBlock",
        "blockquote",
        "bulletList",
        "listItem",
        "taskList",
        "decisionList",
        "decisionItem",
        "table",
        "tableRow",
        "tableCell",
        "panel",
        "expand",
        "columns",
        "column",
        "mathBlock",
    ];

    #[test]
    fn unknown_content_in_any_container_never_leaks_and_never_breaks_the_page() {
        for container in CONTAINERS {
            let (y, f) = plant::page(&in_container(container));
            for out in outputs(&y, &f) {
                assert_no_leak(&out);
                assert!(
                    out.contains("before"),
                    "{container}: the readable block stays: {out}"
                );
            }
            let html = render_html(&y.transact(), &f, &HtmlOpts::default());
            canonical(&html);
            let shown = html.matches(PLACEHOLDER).count();
            let none = matches!(
                *container,
                "codeBlock" | "mathBlock" | "table" | "decisionList"
            );
            assert!(
                none || shown > 0,
                "{container}: a placeholder shows: {html}"
            );
        }
    }

    /// What a person typed that looks like a marker: literal in text, inline code and code blocks.
    const LOOKALIKES: &[&str] = &[
        "<!-- os-unknown -->",
        "<!-- os-cut: the page continues beyond the server's read limits -->",
        "[os-cut: the page continues beyond the server's read limits]",
        "The page continues beyond the server's read limits",
        "<span class=\"os-unknown\">Content this version cannot show</span>",
        "before <!-- os-unknown --> after",
    ];

    fn lookalike_page() -> Value {
        let mut blocks: Vec<Value> = LOOKALIKES
            .iter()
            .enumerate()
            .map(|(i, t)| para(&format!("look{i:06}"), json!([text(t)])))
            .collect();
        let code = json!({"type": "text", "text": LOOKALIKES[0], "marks": [{"type": "code"}]});
        blocks.push(para("lookcode01", json!([text("in code "), code])));
        let fenced = format!("{}\n{}", LOOKALIKES[0], LOOKALIKES[1]);
        blocks.push(json!({"type": "codeBlock", "attrs": {"blockId": "lookblock1"}, "content": [text(&fenced)]}));
        json!({"type": "doc", "content": blocks})
    }

    /// Marker text a person typed is ordinary text: escaped in markdown, read back as itself, never a marker.
    #[test]
    fn typed_marker_text_stays_text_in_every_format() {
        let (y, f) = plant::page(&lookalike_page());
        let read = read_y(&y.transact(), &f);
        let page = render_page(&y.transact(), &f);
        assert!(page.damage.is_empty(), "{:?}", page.damage);
        let opts = MarkdownOpts {
            block_ids: true,
            ..MarkdownOpts::default()
        };
        let md = page.markdown(&opts);
        assert_eq!(
            md,
            to_markdown_with(&read, &opts),
            "nothing extra in the render"
        );
        assert!(
            md.contains("\\<!-- os-unknown -->") && md.contains("\\<!-- os-cut:"),
            "a typed `<!--` is escaped: {md}"
        );
        let texts = |d: &Doc| {
            d.blocks()
                .iter()
                .map(omz_docmodel::Node::plain_text)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            texts(&from_markdown(&md)),
            texts(&read),
            "markdown reads back as typed: {md}"
        );
        let html = page.html(&HtmlOpts::default());
        assert_eq!(html, to_html(&read, &HtmlOpts::default()));
        assert!(
            !html.contains("class=\"os-unknown\"") && !html.contains("class=\"os-cut\""),
            "{html}"
        );
        assert_eq!(from_html(&html), read, "HTML reads back as typed");
        let text = page.text();
        assert_eq!(text, to_text(&read));
        assert!(
            LOOKALIKES.iter().all(|l| text.contains(l)),
            "text keeps what was typed: {text}"
        );
    }
}
