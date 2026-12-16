// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Plain HTML blocks: paragraphs, headings (and their anchors), quotes, rules, breaks, `pre`, code blocks.
use super::cx::{Cx, Fl, Item, node, para};
use super::flow::visible;
use crate::model::Node;
use serde_json::Value;
use std::slice;

/// `p`: a paragraph (text-align kept); blocks inside it are lifted out around it.
pub(super) fn paragraph(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let align = super::inline::text_align(cx.dom.attr(el, "style"));
    let proto = node("paragraph", &[("textAlign", align)], Vec::new());
    textblock(cx, el, fl, &proto)
}

/// `h1`-`h6`; each heading is an anchor named by its text without whitespace (`#h-<blockId>`).
pub(super) fn heading(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let level = cx
        .dom
        .name(el)
        .trim_start_matches('h')
        .parse::<u64>()
        .unwrap_or(1)
        .clamp(1, 6);
    let align = super::inline::text_align(cx.dom.attr(el, "style"));
    let proto = node(
        "heading",
        &[("level", Value::from(level)), ("textAlign", align)],
        Vec::new(),
    );
    let mut out = textblock(cx, el, fl, &proto);
    for it in &mut out {
        if let Item::Block(b) = it
            && b.kind == "heading"
        {
            let name: String = b
                .plain_text()
                .chars()
                .filter(|c| !c.is_whitespace())
                .collect();
            if !name.is_empty() {
                let id = cx.ensure_id(b);
                cx.heading_anchor(name, &id);
            }
        }
    }
    out
}

/// Inline content of a paragraph/heading; blocks inside it split it, except images, which follow the text.
fn textblock(cx: &mut Cx<'_>, el: usize, fl: &Fl, proto: &Node) -> Vec<Item> {
    let items = cx.items(el, &fl.text());
    let (items, images) = lift_images(items);
    let (mut blocks, left) = cx.group_text(items, proto);
    if !images.is_empty() {
        cx.lossy(
            "image.inline",
            "an image inside text was moved after the text (no inline images)",
        );
        blocks.extend(images);
    }
    let mut out: Vec<Item> = blocks.into_iter().map(Item::Block).collect();
    out.extend(left.into_iter().map(Item::Target));
    out
}

/// Images sitting in a line of text (icons), taken out so the sentence stays whole.
fn lift_images(items: Vec<Item>) -> (Vec<Item>, Vec<Node>) {
    let texty = items
        .iter()
        .any(|i| matches!(i, Item::Inline(n) if visible(slice::from_ref(n))));
    if !texty {
        return (items, Vec::new());
    }
    let mut rest = Vec::with_capacity(items.len());
    let mut images = Vec::new();
    for it in items {
        match it {
            Item::Block(b) if b.kind == "image" => images.push(b),
            other @ (Item::Inline(_) | Item::Block(_) | Item::Target(_)) => rest.push(other),
        }
    }
    (rest, images)
}

pub(super) fn blockquote(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let content = cx.blocks_of(el, &fl.nest(1));
    vec![Item::Block(cx.container("blockquote", &[], content))]
}

pub(super) fn rule(_cx: &mut Cx<'_>, _el: usize, _fl: &Fl) -> Vec<Item> {
    vec![Item::Block(node("horizontalRule", &[], Vec::new()))]
}

pub(super) fn hard_break(_cx: &mut Cx<'_>, _el: usize, fl: &Fl) -> Vec<Item> {
    vec![Item::Inline(super::cx::atom("hardBreak", &[], fl))]
}

/// `pre`: a plain code block keeping its whitespace.
pub(super) fn pre(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    let t = cx.dom.text(el);
    let t = t.strip_prefix('\n').unwrap_or(&t);
    vec![Item::Block(code_block(
        Value::Null,
        Value::Null,
        LineNumbers::Hidden,
        t,
    ))]
}

flag! {
    /// Whether a code block shows line numbers.
    pub(super) enum LineNumbers { Shown, Hidden }
}

pub(super) fn code_block(
    language: Value,
    title: Value,
    line_numbers: LineNumbers,
    text: &str,
) -> Node {
    let text = text.trim_end_matches(['\n', '\r']);
    let content = if text.is_empty() {
        Vec::new()
    } else {
        vec![Node::text(text, Vec::new())]
    };
    let attrs = [
        ("language", language),
        ("title", title),
        (
            "lineNumbers",
            Value::Bool(line_numbers == LineNumbers::Shown),
        ),
    ];
    node("codeBlock", &attrs, content)
}

/// Containers need at least one block.
pub(super) fn non_empty(blocks: Vec<Node>) -> Vec<Node> {
    if blocks.is_empty() {
        vec![para(Vec::new())]
    } else {
        blocks
    }
}
