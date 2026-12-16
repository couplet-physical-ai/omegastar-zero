// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! `ac:structured-macro` / `ac:macro`: parameter helpers, the dispatch table, and the text-like macros.
use super::cx::{Cx, Fl, Item, Target, atom, cut16, node, opt_str, para};
use super::flow::Handler;
use super::{NoteKind, cite, code, layout, math, media, nav, rendered};
use crate::confluence::textblocks::LineNumbers;
use crate::model::{Mark, Node};
use serde_json::{Value, json};

static MACROS: &[(&str, Handler)] = &[
    ("code", code::code),
    ("noformat", code::noformat),
    ("info", info),
    ("note", note),
    ("tip", tip),
    ("warning", warning),
    ("panel", panel_macro),
    ("expand", expand),
    ("toc", toc),
    ("toc-zone", transparent),
    ("div", transparent),
    ("chart", transparent),
    ("anchor", anchor),
    ("status", status),
    ("details", details),
    ("quote", quote),
    ("html", code::html),
    ("unmigrated-wiki-markup", code::plain_code),
    ("plantuml", code::plain_code),
    ("mathinline", code::math_inline),
    ("eazy-math-inline", code::math_inline),
    ("latex-inline", code::math_inline),
    ("mathblock", code::math_block),
    ("latex-formatting", code::math_block),
    ("latex-block", code::math_block),
    ("eazy-math-block", code::math_block),
    ("easy-math-block", code::math_block),
    ("easy-math-inline", code::math_inline),
    ("mathblock-ref", math::block_ref),
    ("mathblock-table", math::table),
    ("unit", math::unit),
    ("captioneditem", cite::captioned),
    ("caption-ref", cite::caption_ref),
    ("doi-cite", cite::cite),
    ("single-cite-plain", cite::cite),
    ("cite-summary", cite::summary),
    ("recently-updated", rendered::snapshot),
    ("blog-posts", rendered::snapshot),
    ("contributors", rendered::snapshot),
    ("contentbylabel", rendered::snapshot),
    ("listlabels", rendered::snapshot),
    ("livesearch", rendered::search_box),
    ("native-embed:whiteboard", nav::native_embed),
    ("native-embed:database", nav::native_embed),
    ("mermaid-macro", code::mermaid),
    ("mermaid", code::mermaid),
    ("section", layout::section_macro),
    ("column", layout::orphan_column),
    ("children", nav::children),
    ("pagetree", nav::pagetree),
    ("pagetreesearch", nav::search_box),
    ("excerpt", nav::excerpt),
    ("multiexcerpt-macro", nav::excerpt),
    ("multiexcerpt", nav::excerpt),
    ("excerpt-include", nav::excerpt_include),
    ("include", nav::include),
    ("multiexcerpt-include-macro", nav::multi_include),
    ("multiexcerpt-include", nav::multi_include),
    ("jira", nav::jira),
    ("jiraissues", nav::jira),
    ("profile", nav::profile),
    ("roadmap", nav::roadmap),
    ("attachments", nav::attachments),
    ("view-file", media::view_file),
    ("viewpdf", media::view_file),
    ("viewxls", media::view_file),
    ("viewppt", media::view_file),
    ("viewdoc", media::view_file),
    ("multimedia", media::multimedia),
    ("widget", media::widget),
    ("iframe", media::iframe),
    ("gallery", media::gallery),
    ("drawio", media::drawio),
    ("inc-drawio", media::inc_drawio),
    ("gliffy", media::gliffy),
    ("mermaid-cloud", media::mermaid_cloud),
];

const PANEL_STYLE: &[&str] = &[
    "titlebgcolor",
    "titlecolor",
    "borderstyle",
    "bordercolor",
    "borderwidth",
];
const TONES: &[(&str, &str)] = &[
    ("green", "success"),
    ("red", "error"),
    ("yellow", "warning"),
    ("blue", "info"),
    ("purple", "discovery"),
    ("grey", "neutral"),
    ("gray", "neutral"),
];

pub(super) fn macro_name(cx: &Cx<'_>, el: usize) -> String {
    cx.dom
        .attr(el, "ac:name")
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

pub(super) fn macro_el(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let name = macro_name(cx, el);
    match MACROS.iter().find(|(n, _)| *n == name) {
        Some((_, h)) => h(cx, el, fl),
        None => unknown(cx, el, fl, &name),
    }
}

/// `(name, element)` of each `ac:parameter` (`ac:default-parameter` is the unnamed one).
pub(super) fn params(cx: &Cx<'_>, el: usize) -> Vec<(String, usize)> {
    let dom = cx.dom;
    let named = |p: usize| match dom.name(p) {
        "ac:parameter" => Some(dom.attr(p, "ac:name").unwrap_or("").trim().to_string()),
        "ac:default-parameter" => Some(String::new()),
        _ => None,
    };
    dom.child_els(el)
        .filter_map(|p| named(p).map(|n| (n, p)))
        .collect()
}

pub(super) fn param_el(cx: &Cx<'_>, el: usize, name: &str) -> Option<usize> {
    params(cx, el)
        .into_iter()
        .find(|(n, _)| n.eq_ignore_ascii_case(name))
        .map(|(_, p)| p)
}

/// A parameter's value: the key of a `ri:` element inside it, else its text; `None` when empty.
pub(super) fn param(cx: &Cx<'_>, el: usize, name: &str) -> Option<String> {
    let v = param_value(cx, param_el(cx, el, name)?);
    (!v.is_empty()).then_some(v)
}

const RI_KEYS: &[(&str, &str)] = &[
    ("ri:page", "ri:content-title"),
    ("ri:blog-post", "ri:content-title"),
    ("ri:space", "ri:space-key"),
    ("ri:user", "ri:account-id"),
    ("ri:attachment", "ri:filename"),
    ("ri:url", "ri:value"),
];

pub(super) fn param_value(cx: &Cx<'_>, p: usize) -> String {
    let dom = cx.dom;
    if let Some(r) = dom.find(p, &|n| n.starts_with("ri:")) {
        let key = RI_KEYS
            .iter()
            .find(|(n, _)| *n == dom.name(r))
            .map_or("", |(_, k)| k);
        let v = dom
            .attr(r, key)
            .or_else(|| dom.attr(r, "ri:userkey"))
            .unwrap_or("");
        return v.trim().to_string();
    }
    dom.text(p).trim().to_string()
}

pub(super) fn body_el(cx: &Cx<'_>, el: usize) -> Option<usize> {
    cx.dom.child(el, "ac:rich-text-body")
}

pub(super) fn plain_body(cx: &Cx<'_>, el: usize) -> Option<String> {
    cx.dom
        .child(el, "ac:plain-text-body")
        .map(|b| cx.dom.text(b))
}

pub(super) fn is_true(v: Option<String>) -> bool {
    v.is_some_and(|v| v.trim().eq_ignore_ascii_case("true"))
}

/// A macro with no mapping: body kept in place, else plain body as code, else a fallback paragraph. A quiet
/// macro (`ConfluenceCtx::quiet_macros`) shows one short line instead of the fallback, before any body.
pub(super) fn unknown(cx: &mut Cx<'_>, el: usize, fl: &Fl, name: &str) -> Vec<Item> {
    unmapped(cx, el, name);
    let mut out = quiet_line(cx, name);
    if let Some(b) = body_el(cx, el) {
        out.extend(cx.items(b, fl));
        return out;
    }
    if let Some(t) = plain_body(cx, el) {
        out.push(Item::Block(super::textblocks::code_block(
            Value::Null,
            Value::Null,
            LineNumbers::Hidden,
            &t,
        )));
        return out;
    }
    if out.is_empty() {
        fallback(cx, el, fl, name)
    } else {
        out
    }
}

/// For a macro in `ConfluenceCtx::quiet_macros`: the single line that marks where it was; else nothing.
fn quiet_line(cx: &Cx<'_>, name: &str) -> Vec<Item> {
    if !cx.ctx.quiet_macros.contains(name) {
        return Vec::new();
    }
    let line = Node::text(&format!("[{name} \u{2014} not migrated]"), Vec::new());
    vec![Item::Block(node("paragraph", &[], vec![line]))]
}

/// An `unmapped_macro` note listing parameter names only (values may be page text).
pub(super) fn unmapped(cx: &mut Cx<'_>, el: usize, name: &str) {
    let names: Vec<String> = params(cx, el)
        .iter()
        .map(|(n, _)| super::cx::safe_token(n, 64).unwrap_or_else(|| "?".into()))
        .collect();
    let detail = if names.is_empty() {
        "no parameters".to_string()
    } else {
        format!("parameters: {}", names.join(", "))
    };
    cx.note(NoteKind::UnmappedMacro, name, &detail);
}

/// `[<name> macro — not migrated]` followed by its parameters as code text, so the page shows what was there.
pub(super) fn fallback(cx: &mut Cx<'_>, el: usize, fl: &Fl, name: &str) -> Vec<Item> {
    let name = if name.is_empty() { "unnamed" } else { name };
    let mut content = vec![Node::text(
        &format!("[{name} macro \u{2014} not migrated]"),
        Vec::new(),
    )];
    let shown: Vec<String> = params(cx, el)
        .into_iter()
        .map(|(k, p)| (k, cut16(&param_value(cx, p), 200)))
        .filter(|(_, v)| !v.is_empty())
        .map(|(k, v)| if k.is_empty() { v } else { format!("{k}={v}") })
        .collect();
    if !shown.is_empty() {
        content.push(Node::text(" ", Vec::new()));
        content.push(Node::text(&shown.join("; "), vec![Mark::new("code")]));
    }
    if fl.inline {
        content.into_iter().map(Item::Inline).collect()
    } else {
        vec![Item::Block(para(content))]
    }
}

fn transparent(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let name = macro_name(cx, el);
    unmapped(cx, el, &name);
    body_el(cx, el).map_or_default(|b| cx.items(b, fl))
}

fn details(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    if is_true(param(cx, el, "hidden")) {
        cx.lossy("details.hidden", "hidden page properties are shown");
    }
    body_el(cx, el).map_or_default(|b| cx.items(b, fl))
}

fn info(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    panel(cx, el, fl, "info", Value::Null)
}

fn note(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    panel(cx, el, fl, "note", Value::Null)
}

fn tip(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    panel(cx, el, fl, "tip", Value::Null)
}

fn warning(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    panel(cx, el, fl, "warning", Value::Null)
}

/// Classic `panel`: the panel kind of its background colour (`panel_kind`), else a neutral `note` panel; other
/// colours and borders are never carried (+ one lossy note).
fn panel_macro(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let bg = param(cx, el, "bgColor");
    let (kind, exact) = bg.as_deref().map_or(("note", true), panel_kind);
    let styled = params(cx, el)
        .iter()
        .any(|(n, _)| PANEL_STYLE.contains(&n.to_ascii_lowercase().as_str()));
    if styled || !exact {
        cx.lossy(
            "panel.style",
            "panel colours and border were dropped (panels render neutrally)",
        );
    }
    let emoji = opt_str(param(cx, el, "panelIconText").map(|e| cut16(&e, 32)));
    panel(cx, el, fl, kind, emoji)
}

/// Panel kinds by the colour family they show (info blue, note purple, tip teal, success green, warning yellow,
/// error red).
const PANEL_COLOURS: &[(&str, &str)] = &[
    ("blue", "info"),
    ("purple", "note"),
    ("teal", "tip"),
    ("green", "success"),
    ("yellow", "warning"),
    ("red", "error"),
    ("orange", "warning"),
    ("pink", "error"),
];

/// The panel kind showing background `css`, and whether that is its own colour family (orange, pink and colours
/// off the palette are nearest; a gray or white panel stays a neutral `note`).
pub(super) fn panel_kind(css: &str) -> (&'static str, bool) {
    let Some((token, exact)) = super::colors::bg_token(css) else {
        return ("note", false);
    };
    match PANEL_COLOURS
        .iter()
        .enumerate()
        .find(|(_, (t, _))| *t == token)
    {
        Some((i, &(_, kind))) => (kind, exact && i < 6),
        None => ("note", false),
    }
}

/// A panel; a `title` parameter becomes a bold first paragraph.
pub(super) fn panel(cx: &mut Cx<'_>, el: usize, fl: &Fl, kind: &str, emoji: Value) -> Vec<Item> {
    let mut blocks = Vec::new();
    if let Some(t) = param(cx, el, "title") {
        blocks.push(para(vec![Node::text(&t, vec![Mark::new("bold")])]));
    }
    if let Some(b) = body_el(cx, el) {
        blocks.extend(cx.blocks_of(b, &fl.nest(1)));
    }
    vec![Item::Block(cx.container(
        "panel",
        &[("kind", json!(kind)), ("emoji", emoji)],
        blocks,
    ))]
}

fn expand(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let title = cut16(&param(cx, el, "title").unwrap_or_default(), 500);
    let blocks = body_el(cx, el).map_or_default(|b| cx.blocks_of(b, &fl.nest(1)));
    vec![Item::Block(cx.container(
        "expand",
        &[("title", json!(title))],
        blocks,
    ))]
}

fn quote(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let blocks = body_el(cx, el).map_or_default(|b| cx.blocks_of(b, &fl.nest(1)));
    vec![Item::Block(cx.container("blockquote", &[], blocks))]
}

fn toc(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    let level = |name: &str, d: u64| {
        param(cx, el, name)
            .and_then(|v| v.trim().parse::<u64>().ok())
            .map_or(d, |v| v.clamp(1, 6))
    };
    let (min, max) = (level("minLevel", 1), level("maxLevel", 3));
    let flat = param(cx, el, "type").is_some_and(|t| !t.eq_ignore_ascii_case("list"));
    let picky = ["exclude", "include", "separator"]
        .iter()
        .any(|p| param(cx, el, p).is_some());
    if flat || picky || is_true(param(cx, el, "outline")) {
        cx.lossy(
            "toc.params",
            "table-of-contents filters and styles were dropped",
        );
    }
    vec![Item::Block(node(
        "toc",
        &[
            ("minLevel", json!(min.min(max))),
            ("maxLevel", json!(max.max(min))),
        ],
        Vec::new(),
    ))]
}

fn anchor(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    let name =
        param(cx, el, "").or_else(|| params(cx, el).first().map(|(_, p)| param_value(cx, *p)));
    name.filter(|n| !n.is_empty())
        .map_or_default(|n| vec![Item::Target(Target::Anchor(n))])
}

fn status(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let title = param(cx, el, "title").unwrap_or_default();
    let shown = cut16(&title, 64);
    if shown.len() < title.len() {
        cx.lossy("status.text", "a long status text was shortened");
    }
    let colour = param(cx, el, "colour")
        .or_else(|| param(cx, el, "color"))
        .unwrap_or_default()
        .to_ascii_lowercase();
    let tone = TONES
        .iter()
        .find(|(c, _)| *c == colour)
        .map_or("neutral", |(_, t)| t);
    vec![Item::Inline(atom(
        "status",
        &[("text", json!(shown)), ("tone", json!(tone))],
        fl,
    ))]
}
