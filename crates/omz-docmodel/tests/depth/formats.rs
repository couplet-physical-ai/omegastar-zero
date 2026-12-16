// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! 10 000-deep JSON, markdown, HTML and Confluence input on a 1 MiB stack: refused (JSON) or read within
//! `MAX_DEPTH` with the deep part flattened (markdown, HTML, Confluence).
use super::{DEEP, assert_bounded, small};
use omz_docmodel::{
    ConfluenceCtx, Doc, MAX_DEPTH, Node, SchemaErrorCode, from_confluence_storage, from_html,
    from_html_noted, from_html_onto, from_markdown, from_markdown_noted, from_markdown_onto,
    repair, to_text, validate,
};
use serde_json::{Map, Value, json};
use std::fmt::Write as _;

/// `levels` nested blockquotes around a paragraph, as JSON text.
fn json_text(levels: usize) -> String {
    let open = r#"{"type":"blockquote","content":["#.repeat(levels);
    let close = "]}".repeat(levels);
    format!(r#"{{"type":"doc","content":[{open}{{"type":"paragraph"}}{close}]}}"#)
}

#[test]
fn json_10000_deep_is_refused() {
    small(|| {
        assert!(
            serde_json::from_str::<Value>(&json_text(DEEP)).is_err(),
            "serde_json stops at 128 levels"
        );
        let parsed: Value = serde_json::from_str(&json_text(62)).unwrap_or_else(|e| panic!("{e}"));
        let e = validate(parsed)
            .err()
            .unwrap_or_else(|| panic!("63 node levels validate"));
        assert_eq!(e.code, SchemaErrorCode::TooDeep);
        let ok: Value =
            serde_json::from_str(&json_text(MAX_DEPTH - 3)).unwrap_or_else(|e| panic!("{e}"));
        assert!(validate(ok).is_ok(), "48 node levels validate");
    });
}

/// A `Value` nested `levels` blockquotes deep, built bottom-up without `json!` (it would serialize `v` again).
fn deep_value(levels: usize) -> Value {
    let node = |kind: &str, v: Value| {
        let map = Map::from_iter([
            ("type".to_string(), json!(kind)),
            ("content".to_string(), Value::Array(vec![v])),
        ]);
        Value::Object(map)
    };
    let mut v = json!({"type": "paragraph"});
    for _ in 0..levels {
        v = node("blockquote", v);
    }
    node("doc", v)
}

#[test]
fn validate_refuses_a_10000_deep_value() {
    small(|| {
        let e = validate(deep_value(DEEP))
            .err()
            .unwrap_or_else(|| panic!("validated"));
        assert_eq!(e.code, SchemaErrorCode::TooDeep);
    });
}

#[test]
fn repair_cuts_a_10000_deep_node() {
    small(|| {
        let mut n = Node::element(
            "paragraph",
            Map::new(),
            vec![Node::text("deep", Vec::new())],
        );
        for _ in 0..DEEP {
            n = Node::element("blockquote", Map::new(), vec![n]);
        }
        assert_bounded("repair", &repair(n));
    });
}

fn md_inputs() -> Vec<(&'static str, String)> {
    let indented = (0..400).fold(String::new(), |mut out, i| {
        writeln!(out, "{}- level {i}", "  ".repeat(i)).unwrap_or_default();
        out
    });
    vec![
        ("quotes", format!("{} deep", ">".repeat(DEEP))),
        ("bullets", format!("{}deep", "- ".repeat(DEEP))),
        ("ordered", format!("{}deep", "1. ".repeat(DEEP))),
        ("quoted lists", format!("{}deep", "> - ".repeat(DEEP / 2))),
        ("indented lists", indented),
        (
            "emphasis",
            format!("{}deep{}", "*".repeat(DEEP), "*".repeat(DEEP)),
        ),
        (
            "links",
            format!(
                "{}deep{}",
                "[".repeat(DEEP),
                "](https://x.example)".repeat(DEEP)
            ),
        ),
        (
            "inline html",
            format!("{}deep{}", "<span>".repeat(DEEP), "</span>".repeat(DEEP)),
        ),
        ("html blocks", format!("{}\n\ndeep\n", "<div>".repeat(DEEP))),
    ]
}

#[test]
fn markdown_10000_deep_is_flattened() {
    small(|| {
        for (label, md) in md_inputs() {
            let doc = from_markdown(&md);
            assert_bounded(label, &doc);
            assert!(
                to_text(&doc).contains("deep") || label == "indented lists",
                "{label}: text kept"
            );
            assert_bounded(label, &from_markdown_noted(&md).0);
            assert_bounded(label, &from_markdown_onto(&Doc::empty(), &md));
        }
    });
}

fn nested(open: &str, close: &str) -> String {
    format!("{}deep{}", open.repeat(DEEP), close.repeat(DEEP))
}

#[test]
fn html_10000_deep_is_flattened() {
    small(|| {
        let inputs = [
            ("<div>", "</div>"),
            ("<blockquote>", "</blockquote>"),
            ("<ul><li>", "</li></ul>"),
            ("<ol><li><p>", "</p></li></ol>"),
            ("<b>", "</b>"),
            ("<span>", "</span>"),
            ("<table><tr><td>", "</td></tr></table>"),
            ("<details><summary>s</summary>", "</details>"),
            ("<div>", ""),
        ];
        for (open, close) in inputs {
            let html = nested(open, close);
            let doc = from_html(&html);
            assert_bounded(open, &doc);
            assert!(to_text(&doc).contains("deep"), "{open}: text kept");
            assert_bounded(open, &from_html_noted(&html).0);
            assert_bounded(open, &from_html_onto(&Doc::empty(), &html));
        }
    });
}

#[test]
fn confluence_10000_deep_is_flattened() {
    small(|| {
        let panel = (
            r#"<ac:structured-macro ac:name="panel"><ac:rich-text-body>"#,
            "</ac:rich-text-body></ac:structured-macro>",
        );
        let inputs = [
            ("<div>", "</div>"),
            ("<ul><li>", "</li></ul>"),
            ("<blockquote>", "</blockquote>"),
            ("<table><tbody><tr><td>", "</td></tr></tbody></table>"),
            ("<strong><em>", "</em></strong>"),
            panel,
            ("<p>", ""),
        ];
        for (open, close) in inputs {
            let page = from_confluence_storage(&nested(open, close), &ConfluenceCtx::default());
            assert_bounded(open, &page.doc);
            assert!(to_text(&page.doc).contains("deep"), "{open}: text kept");
        }
    });
}
