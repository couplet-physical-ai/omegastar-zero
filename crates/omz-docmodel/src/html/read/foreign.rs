//! Other editors' markup with a meaning in our model: Confluence export-view macros, Atlassian `data-panel-type`
//! panels, Confluence emoticons and Slack's paragraph breaks.
use super::blocks::find_by;
use super::flow::{Flow, collapse};
use super::own::{complete, fit};
use super::{Ctx, Handler, Reader, container};
use crate::html::arena::El;
use crate::html::read::flow::Whitespace;
use crate::model::Node;
use serde_json::{Map, Value};

const CLASSES: &[(&str, Handler)] = &[
    ("confluence-information-macro", info_macro),
    ("expand-container", expand_macro),
    ("status-macro", status_lozenge),
    ("toc-macro", toc_macro),
];

/// Confluence information macros → panel kinds.
const INFO_KINDS: &[(&str, &str)] = &[
    ("information", "info"),
    ("note", "note"),
    ("tip", "tip"),
    ("warning", "warning"),
];

/// AUI lozenge colours → status tones.
const LOZENGES: &[(&str, &str)] = &[
    ("success", "success"),
    ("error", "error"),
    ("current", "warning"),
    ("complete", "info"),
    ("progress", "discovery"),
    ("moved", "warning"),
];

pub(super) fn handler(el: El<'_>) -> Option<Handler> {
    if el.attr("data-stringify-type") == Some("paragraph-break") {
        return Some(paragraph_break);
    }
    if el.attr("data-panel-type").is_some() {
        return Some(panel_type);
    }
    CLASSES
        .iter()
        .find(|(c, _)| el.has_class(c))
        .map(|(_, h)| *h)
}

fn paragraph_break(_: &mut Reader<'_>, _: El<'_>, _: &Ctx, flow: &mut Flow) {
    flow.flush();
}

fn panel(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow, kind: &str) {
    let mut attrs = Map::new();
    attrs.insert("kind".into(), Value::String(kind.into()));
    let dom = r.dom;
    container(
        r,
        dom.children(el.id),
        ctx,
        flow,
        Node::element("panel", attrs, Vec::new()),
    );
}

fn info_macro(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let suffix = el
        .class_suffix("confluence-information-macro-")
        .unwrap_or("");
    let kind = INFO_KINDS
        .iter()
        .find(|(c, _)| *c == suffix)
        .map_or("info", |(_, k)| *k);
    panel(r, el, ctx, flow, kind);
}

fn panel_type(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let kinds = ["info", "note", "tip", "warning", "error", "success"];
    let given = el.attr("data-panel-type").unwrap_or("");
    let kind = kinds.into_iter().find(|k| *k == given).unwrap_or("info");
    panel(r, el, ctx, flow, kind);
}

/// `.expand-container` → `.expand-control-text` is the title, `.expand-content` the body.
fn expand_macro(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let dom = r.dom;
    let title =
        find_by(dom, el.id, &|e| e.has_class("expand-control-text")).map(|t| r.raw_text(t.id));
    let body = find_by(dom, el.id, &|e| e.has_class("expand-content")).map_or(el.id, |b| b.id);
    let mut attrs = Map::new();
    let title = collapse(title.as_deref().unwrap_or("")).trim().to_string();
    attrs.insert("title".into(), fit(&title, 500).into());
    container(
        r,
        dom.children(body),
        ctx,
        flow,
        Node::element("expand", attrs, Vec::new()),
    );
}

fn status_lozenge(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let tone = |c: &str| LOZENGES.iter().find(|(l, _)| *l == c).map(|(_, t)| *t);
    let tone = el
        .classes()
        .filter_map(|c| c.strip_prefix("aui-lozenge-"))
        .find_map(tone)
        .unwrap_or("neutral");
    let text = collapse(&r.raw_text(el.id)).trim().to_string();
    let mut attrs = Map::new();
    attrs.insert("text".into(), fit(&text, 64).into());
    attrs.insert("tone".into(), tone.into());
    push_inline(r, ctx, flow, "status", attrs);
}

fn toc_macro(r: &mut Reader<'_>, _: El<'_>, _: &Ctx, flow: &mut Flow) {
    let node = r.node("toc", Map::new(), Vec::new());
    flow.block(node);
}

/// `<img class="emoticon" data-emoji-fallback="😀" data-emoji-shortname=":grinning:">` → emoji; else its alt text.
pub(super) fn emoticon(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let name = el
        .attr("data-emoji-shortname")
        .map(|n| n.trim_matches(':'))
        .or_else(|| el.attr("data-emoticon-name"));
    let mut attrs = Map::new();
    if let Some(c) = el.attr("data-emoji-fallback").filter(|c| !c.contains('/')) {
        attrs.insert("char".into(), fit(c, 32).into());
    }
    if let Some(n) = name {
        attrs.insert("name".into(), fit(n, 64).into());
    }
    if attrs.is_empty() {
        let alt = el.attr("alt").unwrap_or("");
        return flow.text(alt, &ctx.marks, Whitespace::Collapse);
    }
    push_inline(r, ctx, flow, "emoji", attrs);
}

fn push_inline(
    r: &mut Reader<'_>,
    ctx: &Ctx,
    flow: &mut Flow,
    kind: &str,
    attrs: Map<String, Value>,
) {
    let Some(attrs) = complete(kind, attrs) else {
        return;
    };
    let mut node = r.node(kind, attrs, Vec::new());
    node.marks.clone_from(&ctx.marks);
    flow.inline(node);
}
