// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Numbered figures and citations from Confluence apps: `captioneditem` / `caption-ref`, and `doi-cite` /
//! `single-cite-plain` with their bibliography `cite-summary` (numbers from `Numbers`, in page order).
use super::cx::{Cx, Fl, Item, Target, cut16, node, para, text};
use super::links::{link_mark, safe_link};
use super::lists::first_para;
use super::macros::{body_el, is_true, param};
use super::math::anchor_link;
use crate::confluence::cx::Document;
use crate::model::{Mark, Node};
use crate::urls;
use serde_json::{Value, json};

/// Anchor names of captions and bibliography entries (kept apart from headings and `anchor` macros).
const CAPTION: &str = "caption:";
const REFERENCE: &str = "cite:";

fn trimmed(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// `Figure 3: <caption>` (the label and number the app shows, then the caption parameter).
fn caption_text(cx: &Cx<'_>, el: usize) -> String {
    let label = cx
        .numbers
        .caption_at
        .get(&el)
        .map(|(l, n)| format!("{l} {n}"));
    match (label, trimmed(param(cx, el, "caption"))) {
        (Some(l), Some(c)) => format!("{l}: {c}"),
        (Some(l), None) => l,
        (None, c) => c.unwrap_or_default(),
    }
}

/// `captioneditem`: its body, the numbered caption set on its first uncaptioned image, else a paragraph above or
/// below the body (`position`); `caption-ref` links to that block.
pub(super) fn captioned(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let caption = caption_text(cx, el);
    let anchor = trimmed(param(cx, el, "anchor")).map(|a| format!("{CAPTION}{a}"));
    let mut items = body_el(cx, el).map_or_default(|b| cx.items(b, fl));
    if let Some(img) = items.iter_mut().find_map(uncaptioned_image) {
        img.attrs
            .insert("caption".into(), json!(cut16(&caption, 2000)));
        bind(cx, img, anchor);
        return items;
    }
    if fl.inline {
        items.push(Item::Inline(Node::text(
            &format!(" {caption}"),
            fl.marks.clone(),
        )));
        return items;
    }
    let mut line = para(vec![Node::text(&caption, Vec::new())]);
    bind(cx, &mut line, anchor);
    if param(cx, el, "position").is_some_and(|p| p.trim().eq_ignore_ascii_case("top")) {
        items.insert(0, Item::Block(line));
    } else {
        items.push(Item::Block(line));
    }
    items
}

fn uncaptioned_image(it: &mut Item) -> Option<&mut Node> {
    match it {
        Item::Block(b)
            if b.kind == "image" && b.attrs.get("caption").is_none_or(Value::is_null) =>
        {
            Some(b)
        }
        Item::Inline(_) | Item::Block(_) | Item::Target(_) => None,
    }
}

fn bind(cx: &mut Cx<'_>, block: &mut Node, anchor: Option<String>) {
    if let Some(a) = anchor {
        let id = cx.ensure_id(block);
        cx.bind(Target::Anchor(a), &id);
    }
}

/// `caption-ref`: `Figure 3` linking to the captioned block; an unknown anchor shows `??` as LaTeX does.
pub(super) fn caption_ref(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let anchor = trimmed(param(cx, el, "anchor")).unwrap_or_default();
    match cx.numbers.captions.get(&anchor).cloned() {
        Some((label, n)) => vec![anchor_link(
            cx,
            fl,
            &format!("{CAPTION}{anchor}"),
            &format!("{label} {n}"),
        )],
        None => vec![text("??", fl)],
    }
}

/// `doi-cite` / `single-cite-plain`: the IEEE marker `[n]` (superscript when set), linking to its entry in the
/// page's `cite-summary`, else to the cited work's URL.
pub(super) fn cite(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let Some(n) = cx.numbers.cite_at.get(&el).copied() else {
        return Vec::new();
    };
    let fl = if is_true(param(cx, el, "superscript")) {
        fl.with_mark(Mark::new("superscript"))
    } else {
        fl.clone()
    };
    let shown = format!("[{n}]");
    if cx.numbers.bibliography {
        return vec![anchor_link(cx, &fl, &format!("{REFERENCE}{n}"), &shown)];
    }
    let url = ["addedLink", "addLinkExternal"].iter().find_map(|p| {
        let u = param(cx, el, p)?;
        let u = urls::as_written_pasted(&u).to_string();
        safe_link(&u).then_some(u)
    });
    match url {
        Some(u) => vec![text(&shown, &fl.with_mark(link_mark(&u)))],
        None => vec![text(&shown, &fl)],
    }
}

/// `cite-summary`: the references in number order; each entry is the citation's compiled text (links kept).
pub(super) fn summary(cx: &mut Cx<'_>, _el: usize, fl: &Fl) -> Vec<Item> {
    let refs = cx.numbers.references.clone();
    let inner = fl.nest(2);
    let mut entries = Vec::new();
    for (i, m) in refs.into_iter().enumerate() {
        let blocks = entry(cx, m, &inner);
        let mut li = node("listItem", &[], first_para(blocks));
        bind(cx, &mut li, Some(format!("{REFERENCE}{}", i + 1)));
        entries.push(li);
    }
    if entries.is_empty() {
        return Vec::new();
    }
    vec![Item::Block(node(
        "orderedList",
        &[("start", json!(1))],
        entries,
    ))]
}

/// One reference: the parsed `compiledCite` HTML, else the cited id as text.
fn entry(cx: &mut Cx<'_>, m: usize, fl: &Fl) -> Vec<Node> {
    let rendered = cx.rendered;
    if let Some(dom) = rendered.html.get(&m) {
        let blocks = cx.in_dom(dom, Document::Parameter, |cx| cx.blocks_of(0, fl));
        if !blocks.is_empty() {
            return blocks;
        }
    }
    let id = trimmed(param(cx, m, "citeID")).unwrap_or_default();
    vec![para(if id.is_empty() {
        Vec::new()
    } else {
        vec![Node::text(&id, Vec::new())]
    })]
}
