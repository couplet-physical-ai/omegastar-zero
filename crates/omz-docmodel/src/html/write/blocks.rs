//! The renderer table, and the nodes the editor writes with toDOM (textblocks, lists, quotes, rules, columns).
use super::{W, code, embed, image, inline, media, table, views};
use crate::model::Node;
use serde_json::Value;

type Render = fn(&mut W<'_>, &Node);

const RENDERERS: &[(&str, Render)] = &[
    ("paragraph", |w, n| textblock(w, n, "p")),
    ("heading", heading),
    ("bulletList", |w, n| plain(w, n, "ul", None)),
    ("orderedList", ordered_list),
    ("taskList", |w, n| plain(w, n, "ul", Some("taskList"))),
    ("decisionList", |w, n| {
        plain(w, n, "ul", Some("decisionList"));
    }),
    ("listItem", |w, n| plain(w, n, "li", None)),
    ("taskItem", task_item),
    ("decisionItem", views::decision_item),
    ("blockquote", |w, n| plain(w, n, "blockquote", None)),
    ("codeBlock", code::code_block),
    ("horizontalRule", rule),
    ("table", table::table),
    ("tableRow", table::row),
    ("tableHeader", |w, n| table::cell(w, n, "th")),
    ("tableCell", |w, n| table::cell(w, n, "td")),
    ("image", image::image),
    ("file", media::file),
    ("embed", embed::embed),
    ("linkCard", media::link_card),
    ("panel", views::panel),
    ("expand", views::expand),
    ("columns", columns),
    ("column", column),
    ("toc", views::toc),
    ("childPages", views::child_pages),
    ("include", views::include),
    ("mathBlock", |w, n| views::source(w, n, views::MATH)),
    ("diagram", |w, n| views::source(w, n, views::DIAGRAM)),
];

pub(super) fn renderer(kind: &str) -> Option<Render> {
    RENDERERS.iter().find(|(k, _)| *k == kind).map(|(_, r)| *r)
}

/// `<tag data-block-id [data-type]>children</tag>`.
fn plain(w: &mut W<'_>, n: &Node, tag: &str, data_type: Option<&str>) {
    w.raw("<");
    w.raw(tag);
    w.block_id(n);
    w.attr_opt("data-type", data_type);
    w.raw(">");
    w.children(n);
    close(w, tag);
}

fn close(w: &mut W<'_>, tag: &str) {
    w.raw("</");
    w.raw(tag);
    w.raw(">");
}

fn rule(w: &mut W<'_>, n: &Node) {
    w.raw("<hr");
    w.block_id(n);
    w.raw(">");
}

/// `<p>`/`<hN>` with `data-indent` and `style="text-align:…"` (the editor's textBlockAttrs).
fn textblock(w: &mut W<'_>, n: &Node, tag: &str) {
    w.raw("<");
    w.raw(tag);
    w.block_id(n);
    if n.kind == "heading"
        && let Some(id) = n.block_id()
    {
        w.attr("id", &format!("h-{id}"));
    }
    if let Some(indent) = n
        .attrs
        .get("indent")
        .and_then(Value::as_u64)
        .filter(|i| *i > 0)
    {
        w.attr("data-indent", &indent.to_string());
    }
    if let Some(align) = n.attr_str("textAlign") {
        w.attr("style", &format!("text-align:{align}"));
    }
    w.raw(">");
    inline::content(w, &n.content);
    close(w, tag);
}

fn heading(w: &mut W<'_>, n: &Node) {
    let level = n
        .attrs
        .get("level")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .clamp(1, 6);
    textblock(w, n, &format!("h{level}"));
}

fn ordered_list(w: &mut W<'_>, n: &Node) {
    w.raw("<ol");
    w.block_id(n);
    if let Some(start) = n
        .attrs
        .get("start")
        .and_then(Value::as_u64)
        .filter(|s| *s != 1)
    {
        w.attr("start", &start.to_string());
    }
    w.attr_opt("type", n.attr_str("type"));
    w.raw(">");
    w.children(n);
    w.raw("</ol>");
}

/// `li > label > input[checkbox]` + `div > content`, as the editor's task item.
fn task_item(w: &mut W<'_>, n: &Node) {
    let checked = n
        .attrs
        .get("checked")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    w.raw("<li data-type=\"taskItem\"");
    w.attr("data-checked", if checked { "true" } else { "false" });
    w.block_id(n);
    w.raw("><label><input type=\"checkbox\" disabled");
    if checked {
        w.raw(" checked");
    }
    w.attr("aria-label", task_label(Task::from(checked)));
    w.raw("></label><div>");
    w.children(n);
    w.raw("</div></li>");
}

flag! {
    /// A task item's state.
    enum Task { Done, Open }
}

/// The editor's fixed checkbox label: the state only; the item's text is read right after the box, never copied.
fn task_label(checked: Task) -> &'static str {
    if checked == Task::Done {
        "Completed task"
    } else {
        "Open task"
    }
}

fn columns(w: &mut W<'_>, n: &Node) {
    w.raw("<div");
    w.block_id(n);
    w.raw(" data-type=\"columns\" class=\"os-columns\">");
    w.children(n);
    w.raw("</div>");
}

/// `div.os-column[data-width][style=flex:W 1 0%]`.
fn column(w: &mut W<'_>, n: &Node) {
    w.raw("<div data-type=\"column\" class=\"os-column\"");
    if let Some(width) = n.attrs.get("width").filter(|v| v.is_number()) {
        let text = width.to_string();
        w.attr("data-width", &text);
        if width.as_f64().is_some_and(|f| f != 0.0) {
            w.attr("style", &format!("flex:{text} 1 0%"));
        }
    }
    w.raw(">");
    w.children(n);
    w.raw("</div>");
}
