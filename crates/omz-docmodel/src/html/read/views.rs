//! `DocStatic` node views whose content sits in a known child: code (`div.os-code > pre`), math and diagram
//! sources (`pre.os-source`), and the view classes that name a node type.
use super::blocks::{self, find, find_by};
use super::flow::Flow;
use super::own::{data_attrs, kind as own_kind};
use super::{Ctx, Reader};
use crate::html::arena::El;
use crate::model::Node;
use serde_json::Value;

/// View element class → node type (`os-decision` is read by its list, `os-columns` carry a `data-type`).
const CLASSES: &[(&str, &str)] = &[
    ("os-panel", "panel"),
    ("os-expand", "expand"),
    ("os-code", "codeBlock"),
    ("os-mathblock", "mathBlock"),
    ("os-diagram", "diagram"),
    ("os-image", "image"),
    ("os-file", "file"),
    ("os-embed", "embed"),
    ("os-linkcard", "linkCard"),
    ("os-toc", "toc"),
    ("os-children", "childPages"),
    ("os-include", "include"),
    ("os-pagelink", "pageLink"),
    ("os-entitylink", "entityLink"),
    ("os-mention", "mention"),
    ("os-date", "date"),
    ("os-status", "status"),
    ("os-emoji", "emoji"),
    ("os-math", "math"),
    ("tableWrapper", "table"),
];

/// View chrome: headers, placeholders, rendered output and controls that repeat or decorate the content.
const DECORATION: &[&str] = &[
    "os-panel-head",
    "os-expand-head",
    "os-code-head",
    "os-include-head",
    "os-mathblock-out",
    "os-diagram-out",
    "os-placeholder",
    "os-file-action",
    "os-code-lines",
];

pub(super) fn kind(el: El<'_>) -> Option<&'static str> {
    el.classes()
        .find_map(|c| CLASSES.iter().find(|(k, _)| *k == c))
        .map(|(_, n)| *n)
}

pub(super) fn is_decoration(el: El<'_>) -> bool {
    el.classes().any(|c| DECORATION.contains(&c))
}

/// `div.os-code[data-language][data-block-id]` (+ `is-wrap`, `has-lines`) around `pre > code`; the title is shown
/// only when a `span.os-code-lang` follows it (else that span holds the language label).
pub(super) fn code(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let Some(pre) = find(r.dom, el.id, "pre") else {
        return super::block(r, el, ctx, flow);
    };
    let mut attrs = data_attrs(el, "codeBlock");
    for (class, key) in [("is-wrap", "wrap"), ("has-lines", "lineNumbers")] {
        if el.has_class(class) {
            attrs.insert(key.into(), Value::Bool(true));
        }
    }
    let shown = find_by(r.dom, el.id, &|e| e.has_class("os-code-lang"))
        .and_then(|_| class_el(r, el, "os-code-title"));
    if let Some(title) = shown.filter(|_| !attrs.contains_key("title")) {
        let text = r.raw_text(title.id);
        attrs.insert("title".into(), Value::String(text));
    }
    blocks::code_block(r, pre, attrs, flow);
}

fn class_el<'d>(r: &Reader<'d>, el: El<'d>, class: &str) -> Option<El<'d>> {
    find_by(r.dom, el.id, &|e| e.has_class(class))
}

/// `mathBlock` / `diagram`: the text of `pre.os-source` (`DocStatic`) or of the element itself (`pre[data-type]`).
pub(super) fn source(r: &mut Reader<'_>, el: El<'_>, _: &Ctx, flow: &mut Flow) {
    let Some(kind) = own_kind(el) else { return };
    let dom = r.dom;
    let src = dom
        .child_els(el.id)
        .find(|c| c.has_class("os-source"))
        .unwrap_or(el);
    let text = r.raw_text(src.id);
    let content = if text.is_empty() {
        Vec::new()
    } else {
        vec![Node::text(&text, Vec::new())]
    };
    let node = r.node(kind, data_attrs(el, kind), content);
    flow.block(node);
}
