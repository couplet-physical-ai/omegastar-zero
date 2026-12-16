// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Inline content: marks stay open across adjacent nodes that share them (like `ProseMirror`'s serializer), inline
//! atoms are `span.node-<type>.os-node` views (the editor's `views/inline.tsx`).
use super::{W, doc_url_ok, value_text};
use crate::mentions;
use crate::model::{Mark, Node};
use serde_json::Value;
use std::ops;

/// `ProseMirror`'s break after a textblock that is empty or ends in a non-text node or a newline.
pub(super) const TRAILING_BREAK: &str = "<br class=\"ProseMirror-trailingBreak\">";

type Atom = fn(&mut W<'_>, &Node);

const ATOMS: &[(&str, Atom)] = &[
    ("pageLink", page_link),
    ("entityLink", entity_link),
    ("mention", mention),
    ("date", date),
    ("status", status),
    ("emoji", emoji),
    ("math", math),
];

/// Marks with a fixed element.
const SIMPLE: &[(&str, &str, &str)] = &[
    ("bold", "<strong>", "</strong>"),
    ("italic", "<em>", "</em>"),
    ("underline", "<u>", "</u>"),
    ("strike", "<s>", "</s>"),
    ("code", "<code>", "</code>"),
    ("subscript", "<sub>", "</sub>"),
    ("superscript", "<sup>", "</sup>"),
];

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// A textblock's inline nodes, then `ProseMirror`'s trailing break where it puts one.
pub(super) fn content(w: &mut W<'_>, nodes: &[Node]) {
    let mut open: Vec<(&Mark, &'static str)> = Vec::new();
    for n in nodes {
        let keep = open
            .iter()
            .zip(&n.marks)
            .take_while(|((a, _), b)| *a == *b)
            .count();
        close_to(w, &mut open, keep);
        for m in n.marks.iter().skip(keep) {
            let closer = open_mark(w, m);
            open.push((m, closer));
        }
        node(w, n);
    }
    close_to(w, &mut open, 0);
    if needs_trailing_break(nodes) {
        w.raw(TRAILING_BREAK);
    }
}

fn needs_trailing_break(nodes: &[Node]) -> bool {
    match nodes.last() {
        Some(n) if n.is_text() => n.text.as_deref().unwrap_or("").ends_with('\n'),
        _ => true,
    }
}

fn close_to(w: &mut W<'_>, open: &mut Vec<(&Mark, &'static str)>, keep: usize) {
    while open.len() > keep {
        if let Some((_, closer)) = open.pop() {
            w.raw(closer);
        }
    }
}

/// Opens `m` and returns its closing tag ("" when nothing was opened, e.g. an unsafe link).
fn open_mark(w: &mut W<'_>, m: &Mark) -> &'static str {
    match m.kind.as_str() {
        "link" => link(w, m),
        "textColor" => colored(w, m, "<span data-type=\"textColor\"", "gray", "</span>"),
        "highlight" => colored(w, m, "<mark", "yellow", "</mark>"),
        kind => match SIMPLE.iter().find(|(k, _, _)| *k == kind) {
            Some((_, open, close)) => {
                w.raw(open);
                close
            }
            None => "",
        },
    }
}

fn link(w: &mut W<'_>, m: &Mark) -> &'static str {
    let href = m.attrs.get("href").and_then(Value::as_str).unwrap_or("");
    if !doc_url_ok("link", "href", href) {
        return "";
    }
    let href = w.on_base(href);
    w.raw("<a");
    w.attr("href", &href);
    w.raw(" target=\"_blank\" rel=\"noopener noreferrer nofollow\">");
    "</a>"
}

fn colored(
    w: &mut W<'_>,
    m: &Mark,
    open: &str,
    default: &str,
    close: &'static str,
) -> &'static str {
    w.raw(open);
    w.attr(
        "data-color",
        m.attrs
            .get("color")
            .and_then(Value::as_str)
            .unwrap_or(default),
    );
    w.raw(">");
    close
}

fn node(w: &mut W<'_>, n: &Node) {
    match n.kind.as_str() {
        "text" => w.text(n.text.as_deref().unwrap_or("")),
        "hardBreak" => w.raw("<br>"),
        kind if super::marker::is_inline(kind) => super::marker::inline(w, n),
        kind => {
            if let Some((_, render)) = ATOMS.iter().find(|(k, _)| *k == kind) {
                render(w, n);
            }
        }
    }
}

/// `<span class="node-<type> os-node"><span class="<class>"` (the caller adds attributes, `>` and content).
fn open(w: &mut W<'_>, n: &Node, class: &str) {
    w.view("span", n, "span", class);
}

fn close(w: &mut W<'_>) {
    w.end_view("span", "span");
}

/// `span.os-pagelink[data-page-id] > a[href] > span.os-pagelink-icon + span.os-pagelink-title`.
fn page_link(w: &mut W<'_>, n: &Node) {
    let page = n.attr_str("pageId").unwrap_or("");
    let url = w.page_url(page, n.attr_str("targetBlockId"));
    let title = w.page_title(page).unwrap_or_else(|| "Linked page".into());
    open(w, n, "os-pagelink");
    w.attr_opt("data-page-id", n.attr_str("pageId"));
    w.data_attrs(n, &["pageId"]);
    w.raw("><a");
    w.href_local(&url);
    link_body(w, &title);
    close(w);
}

/// `><span class="os-pagelink-icon" …></span><span class="os-pagelink-title">title</span></a>`.
fn link_body(w: &mut W<'_>, title: &str) {
    w.raw("><span class=\"os-pagelink-icon\" aria-hidden=\"true\"></span><span class=\"os-pagelink-title\">");
    w.text(title);
    w.raw("</span></a>");
}

fn entity_link(w: &mut W<'_>, n: &Node) {
    let (kind, id) = (n.attr_str("kind"), n.attr_str("id"));
    let hook = w.opts.entity_url.as_ref();
    let url = kind.zip(id).map(|(k, i)| {
        hook.and_then(|f| f(k, i))
            .unwrap_or_else(|| format!("#e-{k}-{i}"))
    });
    let title = [n.attr_str("label"), id]
        .into_iter()
        .flatten()
        .find(|s| !s.is_empty())
        .unwrap_or("Unknown");
    open(w, n, "os-entitylink");
    w.attr_opt("data-kind", kind);
    w.data_attrs(n, &["kind"]);
    w.raw("><a");
    if let Some(u) = url {
        entity_href(w, &u);
    }
    link_body(w, title);
    close(w);
}

/// The editor's own `#e-…` fragment, or a hook URL that passes the local URL check.
fn entity_href(w: &mut W<'_>, url: &str) {
    if url.starts_with('#') {
        w.attr("href", url);
    } else {
        w.href_local(url);
    }
}

/// `span.os-mention` with `@Label` (else "someone" / "unknown user"); no address, even from old content.
fn mention(w: &mut W<'_>, n: &Node) {
    let label = n.attr_str("label").filter(|s| !s.is_empty());
    let label = label.unwrap_or(if mentions::person_id(n).is_some() {
        "someone"
    } else {
        "unknown user"
    });
    open(w, n, "os-mention");
    w.data_attrs(n, &[]);
    w.raw(">@");
    w.text(label);
    close(w);
}

fn date(w: &mut W<'_>, n: &Node) {
    let d = n.attr_str("date");
    open(w, n, "os-date");
    w.raw("><time");
    w.attr_opt("datetime", d);
    w.raw(">");
    w.text(&format_date(d.unwrap_or("")));
    w.raw("</time>");
    close(w);
}

/// `2026-11-13` → `Nov 13, 2026` (the editor's en-US format); anything else as written, or "No date".
fn format_date(d: &str) -> String {
    match parse_date(d) {
        Some((y, m, day)) => format!(
            "{} {day}, {y}",
            MONTHS.get(m.wrapping_sub(1)).unwrap_or(&"")
        ),
        None if d.is_empty() => "No date".into(),
        None => d.to_string(),
    }
}

/// `YYYY-MM-DD` with a real month and day.
fn parse_date(d: &str) -> Option<(u32, usize, u32)> {
    let num = |r: ops::Range<usize>| {
        d.get(r)
            .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))?
            .parse()
            .ok()
    };
    let dashes = d.len() == 10 && d.get(4..5) == Some("-") && d.get(7..8) == Some("-");
    let (y, m, day) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let ok = dashes && (1..=days_in(y, m)).contains(&day);
    ok.then_some((y, usize::try_from(m).unwrap_or(0), day))
}

fn days_in(year: u32, month: u32) -> u32 {
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => 0,
    }
}

/// `span.os-status[data-tone] > span.os-status-dot + span.os-status-text`.
fn status(w: &mut W<'_>, n: &Node) {
    let text = n.attr_str("text").unwrap_or("");
    open(
        w,
        n,
        if text.is_empty() {
            "os-status is-empty"
        } else {
            "os-status"
        },
    );
    w.attr("data-tone", n.attr_str("tone").unwrap_or("neutral"));
    w.data_attrs(n, &["tone", "text"]);
    w.raw("><span class=\"os-status-dot\" aria-hidden=\"true\"></span><span class=\"os-status-text\">");
    w.text(if text.is_empty() { "Set status" } else { text });
    w.raw("</span>");
    close(w);
}

/// `span.os-emoji[role=img][aria-label=name][title=:name:]` with the character. Without one it is `is-empty` and
/// shows the editor's `▫`; the class, not the text, says so, so a real `▫` emoji reads back as itself.
fn emoji(w: &mut W<'_>, n: &Node) {
    let name = n.attr_str("name");
    open(
        w,
        n,
        if n.attr_str("char").is_some() {
            "os-emoji"
        } else {
            "os-emoji is-empty"
        },
    );
    w.raw(" role=\"img\"");
    if let Some(name) = name {
        w.attr("aria-label", name);
        w.attr("title", &format!(":{name}:"));
    }
    w.data_attrs(n, &["char", "name"]);
    w.raw(">");
    w.text(n.attr_str("char").unwrap_or("▫"));
    close(w);
}

/// `span.os-math[data-latex] > span.os-math-src` (the client renders `KaTeX`).
fn math(w: &mut W<'_>, n: &Node) {
    let latex = n.attrs.get("latex").map_or_default(value_text);
    open(
        w,
        n,
        if latex.is_empty() {
            "os-math is-empty"
        } else {
            "os-math"
        },
    );
    w.attr("data-latex", &latex);
    w.data_attrs(n, &["latex"]);
    w.raw("><span class=\"os-math-src\">");
    w.text(if latex.is_empty() { "TeX" } else { &latex });
    w.raw("</span>");
    close(w);
}
