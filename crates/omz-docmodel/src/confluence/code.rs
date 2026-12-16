//! Code-like macros: `code`, `noformat`, `html` (never executed), `PlantUML` and wiki markup, math, Mermaid.
use super::cx::{Cx, Fl, Item, cut16, node, opt_str};
use super::macros::{body_el, is_true, macro_name, param, plain_body, unmapped};
use super::textblocks::code_block;
use crate::confluence::textblocks::LineNumbers;
use serde_json::{Value, json};

pub(super) fn code(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    let lang = param(cx, el, "language")
        .and_then(|l| super::tables::language(&l))
        .map_or(Value::Null, |l| json!(l));
    let title = param(cx, el, "title").map(|t| cut16(&t, 200));
    if param(cx, el, "firstline").is_some_and(|v| v.trim() != "1") {
        cx.lossy("code.firstline", "the first line number was dropped");
    }
    let text = plain_body(cx, el)
        .or_else(|| body_el(cx, el).map(|b| cx.dom.text(b)))
        .unwrap_or_default();
    let block = code_block(
        lang,
        opt_str(title.clone()),
        LineNumbers::from(is_true(param(cx, el, "linenumbers"))),
        &text,
    );
    if !is_true(param(cx, el, "collapse")) {
        return vec![Item::Block(block)];
    }
    let label = title
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| "Code".into());
    vec![Item::Block(node(
        "expand",
        &[("title", json!(label))],
        vec![block],
    ))]
}

pub(super) fn noformat(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    let text = plain_body(cx, el).unwrap_or_default();
    vec![Item::Block(code_block(
        Value::Null,
        Value::Null,
        LineNumbers::Hidden,
        &text,
    ))]
}

/// Code-like bodies with no renderer here (`plantuml`, legacy wiki markup): kept as code + note.
pub(super) fn plain_code(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    let name = macro_name(cx, el);
    unmapped(cx, el, &name);
    let lang = if name == "plantuml" {
        json!("plantuml")
    } else {
        Value::Null
    };
    let text = plain_body(cx, el).unwrap_or_default();
    vec![Item::Block(code_block(
        lang,
        Value::Null,
        LineNumbers::Hidden,
        &text,
    ))]
}

/// `html` is never executed or embedded: its source becomes an `html` code block.
pub(super) fn html(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    unmapped(cx, el, "html");
    let text = plain_body(cx, el).unwrap_or_default();
    vec![Item::Block(code_block(
        json!("html"),
        Value::Null,
        LineNumbers::Hidden,
        &text,
    ))]
}

/// The LaTeX source of a math macro: its `body`/`equation` parameter or its plain body.
pub(super) fn latex(cx: &Cx<'_>, el: usize) -> String {
    let p = param(cx, el, "body").or_else(|| param(cx, el, "equation"));
    p.or_else(|| plain_body(cx, el))
        .unwrap_or_default()
        .trim()
        .to_string()
}

pub(super) fn math_inline(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let src = latex(cx, el);
    vec![super::math::inline(cx, &src, fl)]
}

/// A display formula; LaTeX Math's `anchor` numbers it (`math::block`).
pub(super) fn math_block(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    let src = latex(cx, el);
    super::math::block(cx, el, &src, param(cx, el, "anchor"))
}

pub(super) fn mermaid(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    let src = plain_body(cx, el)
        .or_else(|| body_el(cx, el).map(|b| cx.dom.text(b)))
        .unwrap_or_default();
    vec![Item::Block(super::math::block_node(
        "diagram",
        &[("kind", json!("mermaid"))],
        &src,
    ))]
}
