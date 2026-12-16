//! docs-qa W4's markdown findings, one named test each: HTML and `javascript:` autolinks typed into inline math,
//! atom labels and directive attributes; plus the raw-HTML line after a list item's comment.
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
use crate::{check, doc};
use omz_docmodel::{MarkdownOpts, from_markdown, to_markdown, to_markdown_with, validate};
use serde_json::{Value, json};

/// docs-qa W4 payloads (representative: the exact strings were not kept); `//>` is the unquoted-attribute trick.
const XSS: &[&str] = &[
    "<img src=x onerror=alert(1)>",
    "<img src=x onerror=alert(1)//>",
    "<script>alert(1)</script>",
    "<javascript:alert(1)>",
    "<a href=\"javascript:alert(1)\">x</a>",
    "<a href=javascript:alert(1)>x</a>",
    "<!-- x -->",
    "&lt;script&gt;alert(1)&lt;/script&gt;",
    "[x](javascript:alert(1))",
    "www.evil.com",
];

/// Each payload in every position the writer emits text (runs, code, math, atoms, attrs, cells, items, titles).
#[test]
fn qa_payloads_are_inert_in_every_position() {
    for x in XSS {
        let d =
            validate(super::docs::doc(vec![x.to_string()])).unwrap_or_else(|e| panic!("{x}: {e}"));
        check(&d);
    }
}

fn para(content: Value) -> Value {
    json!({"type": "paragraph", "content": content})
}

fn page(blocks: Value) -> omz_docmodel::Doc {
    doc(json!({"type": "doc", "content": blocks}))
}

fn ids() -> MarkdownOpts<'static> {
    MarkdownOpts {
        block_ids: true,
        ..MarkdownOpts::default()
    }
}

#[test]
fn qa_inline_math_with_html_is_not_markup() {
    for x in XSS {
        let d = page(json!([para(
            json!([{"type": "math", "attrs": {"latex": x}}])
        )]));
        let md = to_markdown(&d);
        let markup = x.contains(['<', '[']) || x.contains("www.");
        assert!(!markup || md.starts_with(":math{latex=\""), "{x}: {md}");
        check(&d);
    }
}

/// A backtick in `$…$` would pair with a later code span for a renderer without math and expose its content.
#[test]
fn qa_inline_math_backtick_cannot_open_a_code_span() {
    let code =
        json!({"type": "text", "text": "<script>alert(1)</script>", "marks": [{"type": "code"}]});
    let d = page(json!([para(
        json!([{"type": "math", "attrs": {"latex": "a`b"}}, {"type": "text", "text": " "}, code])
    )]));
    assert!(
        to_markdown(&d).starts_with(":math{latex=\"a\\`b\"}"),
        "{}",
        to_markdown(&d)
    );
    check(&d);
}

#[test]
fn qa_atom_labels_with_html_are_inert() {
    for x in XSS {
        let d = page(json!([para(json!([
            {"type": "mention", "attrs": {"label": x, "email": "ana@x.io"}},
            {"type": "entityLink", "attrs": {"kind": "part", "id": "P-1", "label": x}},
            {"type": "status", "attrs": {"text": x, "tone": "info"}},
            {"type": "emoji", "attrs": {"char": "<b>", "name": x}},
        ]))]));
        assert!(!to_markdown(&d).contains("[<"), "{x}: {}", to_markdown(&d));
        check(&d);
    }
}

#[test]
fn qa_directive_attrs_with_html_are_inert() {
    for x in XSS {
        let d = page(json!([
            para(json!([{"type": "mention", "attrs": {"label": "Ana", "email": x, "id": super::docs::UUID}}])),
            {"type": "expand", "attrs": {"title": x}, "content": [para(json!([{"type": "text", "text": "a"}]))]},
            {"type": "panel", "attrs": {"kind": "info", "emoji": "<b>"}, "content": [para(json!([{"type": "text", "text": "b"}]))]},
            {"type": "codeBlock", "attrs": {"title": x}, "content": [{"type": "text", "text": x}]},
            {"type": "image", "attrs": {"src": "https://x.io/a.png", "alt": x, "caption": x, "width": 640}},
            {"type": "image", "attrs": {"src": "https://x.io/a.png", "alt": x, "caption": x}},
            {"type": "file", "attrs": {"blobId": super::docs::UUID, "name": x, "mime": x}},
        ]));
        assert!(
            !to_markdown(&d).contains("=\"<"),
            "{x}: {}",
            to_markdown(&d)
        );
        assert!(
            !to_markdown(&d).contains("email="),
            "{x}: a mention's address is never written"
        );
        check(&d);
    }
}

/// `- <!-- b:… --> text` is a raw HTML block to `CommonMark`: text that could hold a tag starts on the next line.
#[test]
fn qa_list_item_comment_line_is_never_raw_html() {
    let text = json!([{"type": "text", "text": "<script>alert(1)</script> "}, {"type": "text", "text": "<img src=x onerror=alert(1)>", "marks": [{"type": "code"}]}]);
    let item = |n: u8| {
        let p = json!({"type": "paragraph", "attrs": {"blockId": format!("pitem0000{n}"), "textAlign": "center"}, "content": text});
        json!({"type": "listItem", "attrs": {"blockId": format!("litem0000{n}")}, "content": [p]})
    };
    let d = page(
        json!([{"type": "bulletList", "content": [item(1)]}, {"type": "orderedList", "content": [item(2)]}]),
    );
    let md = to_markdown_with(&d, &ids());
    assert!(
        md.contains("- <!-- b:litem00001 b:pitem00001 align=center -->\n  \\<script>"),
        "{md}"
    );
    assert!(
        to_markdown(&d).contains("1. <!-- align=center -->\n   \\<script>"),
        "{}",
        to_markdown(&d)
    );
    assert_eq!(
        to_markdown_with(&from_markdown(&md), &ids()),
        md,
        "the moved form is stable"
    );
    check(&d);
}

/// Safe text keeps the same-line form agents already read and write.
#[test]
fn safe_item_text_stays_on_the_comment_line() {
    let p = json!({"type": "paragraph", "attrs": {"blockId": "pitem00001"}, "content": [{"type": "text", "text": "a < b & c"}]});
    let d = page(
        json!([{"type": "bulletList", "content": [{"type": "listItem", "attrs": {"blockId": "litem00001"}, "content": [p]}]}]),
    );
    assert!(
        to_markdown_with(&d, &ids()).contains("- <!-- b:litem00001 b:pitem00001 --> a < b & c\n")
    );
    check(&d);
}

/// A paragraph that must not open its line (`[label]:` lookalike) and could hold a tag: the empty-underline guard,
/// never a comment followed by text.
#[test]
fn guarded_paragraph_with_a_tag_is_not_raw_html() {
    let link = json!([{"type": "link", "attrs": {"href": "https://x.io"}}, {"type": "code"}]);
    let p = json!([{"type": "text", "text": "]:", "marks": link}, {"type": "text", "text": " <script>alert(1)</script>"}]);
    let d = page(json!([
        {"type": "paragraph", "attrs": {"blockId": "pguard0001"}, "content": p},
        {"type": "bulletList", "content": [{"type": "listItem", "content": [{"type": "paragraph", "content": p}]}]},
    ]));
    let md = to_markdown_with(&d, &ids());
    assert!(
        md.starts_with("<!-- b:pguard0001 -->\n<u></u>[`]:`](https://x.io)"),
        "{md}"
    );
    check(&d);
}

#[test]
fn bare_urls_in_text_are_not_autolinks() {
    let d = page(json!([para(
        json!([{"type": "text", "text": "www.evil.example https://evil.example/p"}])
    )]));
    assert_eq!(
        to_markdown(&d),
        "www\\.evil.example https\\://evil.example/p\n"
    );
    check(&d);
}

#[test]
fn math_block_with_html_is_a_fence() {
    for x in XSS {
        let d = page(json!([{"type": "mathBlock", "content": [{"type": "text", "text": x}]}]));
        let markup = x.contains(['<', '[']) || x.contains("www.");
        assert!(
            !markup || to_markdown(&d).starts_with("```math\n"),
            "{x}: {}",
            to_markdown(&d)
        );
        check(&d);
    }
}

/// Image titles decode entities and escapes: both are escaped so the caption reads back as typed.
#[test]
fn image_caption_keeps_entities_and_tags_literal() {
    let d = page(
        json!([{"type": "image", "attrs": {"src": "https://x.io/a.png", "alt": "&amp;", "caption": "&lt;b&gt; <i>"}}]),
    );
    assert_eq!(
        to_markdown(&d),
        "![\\&amp;](https://x.io/a.png \"\\&lt;b\\&gt; \\<i>\")\n"
    );
    check(&d);
}
