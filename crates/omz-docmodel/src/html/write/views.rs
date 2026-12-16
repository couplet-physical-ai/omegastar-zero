//! Block node views with content or derived output: panel, expand, decision, code, math, diagram, toc, child
//! pages, include (the editor's `views/blocks.tsx`, minus controls and icons).
use super::W;
use super::code::code_text;
use super::inline;
use crate::model::Node;
use serde_json::Value;

/// Panel kinds and their labels (the editor's `PANEL_META`).
const PANELS: &[(&str, &str)] = &[
    ("info", "Info"),
    ("note", "Note"),
    ("tip", "Tip"),
    ("warning", "Warning"),
    ("error", "Error"),
    ("success", "Success"),
];

/// Most table-of-contents entries in one page (every `toc` block repeats the outline).
const TOC_BUDGET: usize = 5_000;

/// `mathBlock` / `diagram`: view class, output element, placeholder.
#[derive(Clone, Copy)]
pub(super) struct Source {
    class: &'static str,
    out_tag: &'static str,
    out_class: &'static str,
    empty: &'static str,
}

pub(super) const MATH: Source = Source {
    class: "os-mathblock",
    out_tag: "span",
    out_class: "os-math-src",
    empty: "Empty equation",
};
pub(super) const DIAGRAM: Source = Source {
    class: "os-diagram",
    out_tag: "pre",
    out_class: "os-diagram-src",
    empty: "Empty diagram",
};

pub(super) fn panel(w: &mut W<'_>, n: &Node) {
    let kind = n.attr_str("kind").unwrap_or("info");
    let label = PANELS
        .iter()
        .find(|(k, _)| *k == kind)
        .map_or("Info", |(_, l)| *l);
    w.view("div", n, "div", "os-panel");
    w.attr("data-kind", kind);
    w.block_id(n);
    w.raw(" role=\"note\"");
    w.attr("aria-label", label);
    w.data_attrs(n, &["kind"]);
    w.raw("><div class=\"os-panel-head\"><span class=\"os-panel-glyph\" aria-hidden=\"true\">");
    w.text(n.attr_str("emoji").unwrap_or(""));
    w.raw("</span><span class=\"os-panel-label\">");
    w.raw(label);
    w.raw("</span></div><div class=\"os-panel-body\"><div>");
    w.children(n);
    w.raw("</div></div>");
    w.end_view("div", "div");
}

/// Closed as in the editor; open in the standalone page (no script can toggle it there).
pub(super) fn expand(w: &mut W<'_>, n: &Node) {
    let open = w.opts.standalone;
    w.view(
        "div",
        n,
        "div",
        if open {
            "os-expand is-open"
        } else {
            "os-expand"
        },
    );
    w.block_id(n);
    w.data_attrs(n, &["title"]);
    w.raw("><div class=\"os-expand-head\"><button type=\"button\" class=\"os-expand-toggle\"");
    w.raw(if open {
        " aria-expanded=\"true\" aria-label=\"Collapse\">"
    } else {
        " aria-expanded=\"false\" aria-label=\"Expand\">"
    });
    w.raw("</button><span class=\"os-expand-title\">");
    w.text(n.attr_str("title").unwrap_or(""));
    w.raw(if open {
        "</span></div><div class=\"os-expand-body\"><div>"
    } else {
        CLOSED_BODY
    });
    w.children(n);
    w.raw("</div></div>");
    w.end_view("div", "div");
}

const CLOSED_BODY: &str = "</span></div><div class=\"os-expand-body\" style=\"display:none\"><div>";

/// `li.node-decisionItem > div.os-decision[data-state] > span.os-decision-glyph + div.os-decision-body`.
pub(super) fn decision_item(w: &mut W<'_>, n: &Node) {
    let state = n.attr_str("state").unwrap_or("decided");
    w.view("li", n, "div", "os-decision");
    w.attr("data-state", state);
    w.block_id(n);
    w.data_attrs(n, &["state"]);
    let label = if state == "decided" {
        "Decided"
    } else {
        "Undecided"
    };
    w.raw("><span class=\"os-decision-glyph\" role=\"img\"");
    w.attr("aria-label", label);
    w.raw("></span><div class=\"os-decision-body\"><div>");
    inline::content(w, &n.content);
    w.raw("</div></div>");
    w.end_view("li", "div");
}

/// `mathBlock` / `diagram`: the source as the rendered output's fallback, plus the hidden `pre.os-source`.
pub(super) fn source(w: &mut W<'_>, n: &Node, s: Source) {
    let text = n.plain_text();
    w.view("div", n, "div", s.class);
    w.block_id(n);
    w.data_attrs(n, &[]);
    w.raw("><div class=\"");
    w.raw(s.class);
    w.raw("-out\">");
    if text.is_empty() {
        w.raw("<span class=\"os-placeholder\">");
        w.raw(s.empty);
        w.raw("</span>");
    } else {
        out_source(w, &s, &text);
    }
    w.raw("</div><pre class=\"os-source is-collapsed\"><code><div>");
    code_text(w, &text);
    w.raw("</div></code></pre>");
    w.end_view("div", "div");
}

fn out_source(w: &mut W<'_>, s: &Source, text: &str) {
    w.raw("<");
    w.raw(s.out_tag);
    w.attr("class", s.out_class);
    w.raw(">");
    if s.out_tag == "pre" && text.starts_with('\n') {
        w.raw("\n");
    }
    w.text(text);
    w.raw("</");
    w.raw(s.out_tag);
    w.raw(">");
}

/// The headings of the document (blockId, level, text), computed once per render.
#[derive(Default)]
pub(super) struct Toc {
    outline: Option<Vec<(String, u64, String)>>,
    used: usize,
}

/// `nav.os-toc > ol > li[style=padding-left:Npx] > a[href=#h-id]`, entries between `minLevel` and `maxLevel`.
pub(super) fn toc(w: &mut W<'_>, n: &Node) {
    let level = |k: &str, d: u64| n.attrs.get(k).and_then(Value::as_u64).unwrap_or(d);
    let (min, max) = (level("minLevel", 1), level("maxLevel", 3));
    let outline = w.toc.outline.get_or_insert_with(|| outline(w.doc.root()));
    let room = TOC_BUDGET.saturating_sub(w.toc.used);
    let entries: Vec<_> = outline
        .iter()
        .filter(|(_, l, _)| (min..=max).contains(l))
        .take(room)
        .cloned()
        .collect();
    w.toc.used += entries.len();
    w.view("div", n, "nav", "os-toc");
    w.raw(" aria-label=\"Table of contents\"");
    w.block_id(n);
    w.data_attrs(n, &[]);
    w.raw(">");
    if entries.is_empty() {
        w.raw("<span class=\"os-placeholder\">Headings you add appear here</span>");
    } else {
        toc_list(w, &entries);
    }
    w.end_view("div", "nav");
}

fn toc_list(w: &mut W<'_>, entries: &[(String, u64, String)]) {
    let base = entries.iter().map(|(_, l, _)| *l).min().unwrap_or(1);
    w.raw("<ol>");
    for (id, level, text) in entries {
        w.raw("<li");
        w.attr(
            "style",
            &format!("padding-left:{}px", level.saturating_sub(base) * 16),
        );
        w.raw("><a");
        w.attr("href", &format!("#h-{id}"));
        w.raw(">");
        w.text(if text.is_empty() {
            "Untitled heading"
        } else {
            text
        });
        w.raw("</a></li>");
    }
    w.raw("</ol>");
}

/// Headings with a block id in document order; text is their text nodes only (the editor's `staticOutline`).
fn outline(root: &Node) -> Vec<(String, u64, String)> {
    let mut out = Vec::new();
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        if n.kind != "heading" {
            stack.extend(n.content.iter().rev());
            continue;
        }
        if let Some(id) = n.block_id() {
            let level = n.attrs.get("level").and_then(Value::as_u64).unwrap_or(1);
            let text = n.content.iter().filter_map(|c| c.text.as_deref()).collect();
            out.push((id.to_string(), level, text));
        }
    }
    out
}

/// The server knows no child pages: the editor's empty state.
pub(super) fn child_pages(w: &mut W<'_>, n: &Node) {
    w.view("div", n, "nav", "os-children");
    w.raw(" aria-label=\"Child pages\"");
    w.block_id(n);
    w.data_attrs(n, &[]);
    w.raw("><span class=\"os-placeholder\">No child pages yet</span>");
    w.end_view("div", "nav");
}

/// `div.os-include > div.os-include-head > a[href]` (the page title) `+ span.os-include-part`, and an empty
/// `div.os-include-body` (the server does not inline the other page).
pub(super) fn include(w: &mut W<'_>, n: &Node) {
    let page = n.attr_str("pageId");
    let target = n.attr_str("targetBlockId");
    w.view("div", n, "div", "os-include");
    w.block_id(n);
    w.data_attrs(n, &[]);
    w.raw("><div class=\"os-include-head\"><a");
    if let Some(page) = page {
        let url = w.page_url(page, target);
        w.href_local(&url);
    }
    w.raw(">");
    let title = page
        .and_then(|p| w.page_title(p))
        .unwrap_or_else(|| "Included page".into());
    w.text(&title);
    w.raw("</a>");
    if target.is_some() {
        w.raw("<span class=\"os-include-part\">one block</span>");
    }
    w.raw("</div><div class=\"os-include-body\"></div>");
    w.end_view("div", "div");
}
