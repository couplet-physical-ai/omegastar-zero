//! Textblocks, quotes, code, rules and expands (images: `image.rs`).
use super::flow::{Flow, collapse};
use super::own::{data_attrs, fit};
use super::{Ctx, Reader, container, word};
use crate::html::arena::{Dom, El};
use crate::html::style::{self, Style};
use crate::model::Node;
use serde_json::{Map, Value};

pub(super) fn paragraph(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let st = el.attr("style").map_or_default(style::parse);
    let mut attrs = data_attrs(el, "paragraph");
    align(el, &st, &mut attrs);
    if let Some(level) = st.mso_level {
        attrs.insert(word::TAG.into(), word::tag(r.dom, el, level));
    }
    textblock(
        r,
        el,
        ctx,
        flow,
        Node::element("paragraph", attrs, Vec::new()),
    );
}

pub(super) fn heading(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let st = el.attr("style").map_or_default(style::parse);
    let mut attrs = data_attrs(el, "heading");
    align(el, &st, &mut attrs);
    let level = el
        .name
        .strip_prefix('h')
        .and_then(|d| d.parse::<u64>().ok())
        .unwrap_or(1);
    attrs.insert("level".into(), level.into());
    textblock(
        r,
        el,
        ctx,
        flow,
        Node::element("heading", attrs, Vec::new()),
    );
}

fn align(el: El<'_>, st: &Style, attrs: &mut Map<String, Value>) {
    let legacy = el.attr("align").map(str::to_ascii_lowercase);
    let legacy = legacy
        .as_deref()
        .filter(|a| matches!(*a, "center" | "right" | "justify"));
    if let Some(a) = st
        .align
        .or(legacy)
        .filter(|_| !attrs.contains_key("textAlign"))
    {
        attrs.insert("textAlign".into(), a.into());
    }
}

/// A `<p>`/`<hN>`: its inline content becomes `template` nodes; a textblock inside a textblock just unwraps.
fn textblock(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow, template: Node) {
    if ctx.in_textblock {
        return super::block(r, el, ctx, flow);
    }
    let blocks = r.textblock_of(el.id, ctx, template);
    flow.extend(blocks);
}

pub(super) fn quote(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let dom = r.dom;
    container(
        r,
        dom.children(el.id),
        ctx,
        flow,
        Node::element("blockquote", data_attrs(el, "blockquote"), vec![]),
    );
}

pub(super) fn rule(r: &mut Reader<'_>, el: El<'_>, _: &Ctx, flow: &mut Flow) {
    let node = r.node(
        "horizontalRule",
        data_attrs(el, "horizontalRule"),
        Vec::new(),
    );
    flow.block(node);
}

pub(super) fn code(r: &mut Reader<'_>, el: El<'_>, _: &Ctx, flow: &mut Flow) {
    code_block(r, el, data_attrs(el, "codeBlock"), flow);
}

/// A code block from `pre`'s text (the trailing break `ProseMirror` adds is not text) and `attrs`.
pub(super) fn code_block(
    r: &mut Reader<'_>,
    pre: El<'_>,
    mut attrs: Map<String, Value>,
    flow: &mut Flow,
) {
    if !attrs.contains_key("language")
        && let Some(lang) = language(r.dom, pre)
    {
        attrs.insert("language".into(), Value::String(lang));
    }
    let text = r.raw_text(pre.id);
    let content = if text.is_empty() {
        Vec::new()
    } else {
        vec![Node::text(&text, Vec::new())]
    };
    let node = r.node("codeBlock", attrs, content);
    flow.block(node);
}

/// `class="language-x"` (or `lang-x`) on the pre or its code, Confluence's `brush: x`, or `data-lang`.
fn language(dom: &Dom, el: El<'_>) -> Option<String> {
    let code = dom.child_els(el.id).find(|c| c.name == "code");
    let class = [Some(el), code].into_iter().flatten().find_map(|e| {
        e.classes().find_map(|c| {
            c.strip_prefix("language-")
                .or_else(|| c.strip_prefix("lang-"))
        })
    });
    let brush = || {
        let params = el.attr("data-syntaxhighlighter-params")?;
        params
            .split(';')
            .find_map(|kv| kv.trim().strip_prefix("brush:"))
            .map(str::trim)
    };
    class
        .or_else(brush)
        .or_else(|| el.attr("data-lang"))
        .map(String::from)
}

/// The first descendant element named `name` (bounded search).
pub(super) fn find<'d>(dom: &'d Dom, id: usize, name: &str) -> Option<El<'d>> {
    find_by(dom, id, &|e| e.name == name)
}

pub(super) fn find_by<'d>(
    dom: &'d Dom,
    id: usize,
    pred: &dyn Fn(El<'d>) -> bool,
) -> Option<El<'d>> {
    let mut stack: Vec<usize> = dom.children(id).iter().rev().copied().collect();
    let mut seen = 0;
    while let Some(n) = stack.pop() {
        seen += 1;
        if seen > 512 {
            return None;
        }
        let Some(e) = dom.el(n) else { continue };
        if pred(e) {
            return Some(e);
        }
        stack.extend(dom.children(n).iter().rev());
    }
    None
}

/// `<details><summary>`, ours (`div.os-expand` with `span.os-expand-title`) and the older `details[data-type]`.
pub(super) fn expand(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let dom = r.dom;
    let summary = dom.child_els(el.id).find(|c| c.name == "summary");
    let mut attrs = data_attrs(el, "expand");
    if !attrs.contains_key("title")
        && let Some(title) = expand_title(r, el, summary)
    {
        attrs.insert("title".into(), fit(&title, 500).into());
    }
    let skip = summary.map(|s| s.id);
    let ids: Vec<usize> = dom
        .children(el.id)
        .iter()
        .copied()
        .filter(|&c| Some(c) != skip)
        .collect();
    container(
        r,
        &ids,
        ctx,
        flow,
        Node::element("expand", attrs, Vec::new()),
    );
}

/// The summary's text (exact for ours, folded for pastes) or the view's title (`input` value in the editor).
fn expand_title(r: &mut Reader<'_>, el: El<'_>, summary: Option<El<'_>>) -> Option<String> {
    let own = el.attr("data-type") == Some("expand");
    if let Some(s) = summary {
        let text = r.raw_text(s.id);
        return Some(if own {
            text
        } else {
            collapse(&text).trim().to_string()
        });
    }
    let title = find_by(r.dom, el.id, &|e| e.has_class("os-expand-title"))?;
    match title.attr("value").filter(|_| title.name == "input") {
        Some(v) => Some(v.to_string()),
        None => Some(r.raw_text(title.id)),
    }
}
