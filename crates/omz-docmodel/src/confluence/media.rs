//! Media: images, files, embeds and diagram previews. Attachments always become placeholder refs.
use super::cx::{Cx, Fl, Item, cut16, node, para, text};
use super::links::{
    attachment_kind, card_ok, embed_for, embed_node, link_mark, safe_link, url_fits,
};
use super::macros::{fallback, macro_name, param, param_el, unknown};
use super::{PageKey, RefKind};
use crate::attrs::float_to_u64;
use crate::model::{Mark, Node};
use crate::urls;
use serde_json::{Value, json};

const LAYOUT_ALIGN: &[(&str, &str)] = &[
    ("center", "center"),
    ("align-start", "left"),
    ("align-end", "right"),
    ("left", "left"),
    ("right", "right"),
    ("wrap-left", "wrapLeft"),
    ("wrap-right", "wrapRight"),
    ("wide", "wide"),
    ("full-width", "full"),
];

/// An integer attr value when `v` parses into `[min, max]`, else null.
fn int_in(v: Option<&str>, min: f64, max: f64) -> Value {
    let n = v
        .and_then(|s| s.trim().trim_end_matches("px").parse::<f64>().ok())
        .map(f64::round);
    n.filter(|n| (min..=max).contains(n))
        .map_or(Value::Null, |n| json!(float_to_u64(n)))
}

fn attachment(filename: &str, owner: Option<PageKey>) -> RefKind {
    RefKind::Attachment {
        filename: filename.to_string(),
        owner,
        version_at_save: None,
    }
}

fn filename_of(kind: &RefKind) -> &str {
    match kind {
        RefKind::Attachment { filename, .. } => filename,
        RefKind::Page { .. }
        | RefKind::User { .. }
        | RefKind::Space { .. }
        | RefKind::WikiUrl { .. } => "",
    }
}

fn image_att(cx: &mut Cx<'_>, kind: RefKind, alt: &str, extra: &[(&str, Value)]) -> Node {
    let ph = cx.add_ref(kind, "image", "attachmentId", Some(alt.to_string()));
    let mut attrs = vec![
        ("attachmentId", json!(ph)),
        ("blobId", json!(ph)),
        ("alt", json!(cut16(alt, 1000))),
    ];
    attrs.extend_from_slice(extra);
    node("image", &attrs, Vec::new())
}

fn file_att(cx: &mut Cx<'_>, kind: RefKind, mime: Option<&str>) -> Node {
    let name = filename_of(&kind).to_string();
    let mime = mime
        .or_else(|| super::tables::mime(&name))
        .map_or(Value::Null, |m| json!(m));
    let ph = cx.add_ref(kind, "file", "attachmentId", Some(name.clone()));
    node(
        "file",
        &[
            ("attachmentId", json!(ph)),
            ("blobId", json!(ph)),
            ("name", json!(cut16(&name, 512))),
            ("mime", mime),
        ],
        Vec::new(),
    )
}

/// `ac:image`: attachment → image ref; https URL → `src`; http → a link; else its alt text or a placeholder (+ lossy).
pub(super) fn ac_image(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let d = cx.dom;
    let alt = d
        .attr(el, "ac:alt")
        .or_else(|| d.attr(el, "ac:title"))
        .unwrap_or("")
        .trim()
        .to_string();
    let extra = [
        ("width", int_in(d.attr(el, "ac:width"), 16.0, 4000.0)),
        (
            "align",
            json!(align(d.attr(el, "ac:layout"), d.attr(el, "ac:align"))),
        ),
        ("caption", caption(cx, el)),
        (
            "naturalWidth",
            int_in(d.attr(el, "ac:original-width"), 1.0, 20000.0),
        ),
        (
            "naturalHeight",
            int_in(d.attr(el, "ac:original-height"), 1.0, 20000.0),
        ),
    ];
    if let Some(kind) = d
        .child(el, "ri:attachment")
        .and_then(|t| attachment_kind(cx, t))
    {
        return vec![Item::Block(image_att(cx, kind, &alt, &extra))];
    }
    let url = urls::as_written_pasted(
        d.child(el, "ri:url")
            .and_then(|t| d.attr(t, "ri:value"))
            .unwrap_or(""),
    );
    url_image(cx, url, &alt, &extra, fl)
}

/// `<img src>` from pasted HTML.
pub(super) fn img(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let d = cx.dom;
    let alt = d.attr(el, "alt").unwrap_or("").trim().to_string();
    let extra = [("width", int_in(d.attr(el, "width"), 16.0, 4000.0))];
    url_image(
        cx,
        urls::as_written_pasted(d.attr(el, "src").unwrap_or("")),
        &alt,
        &extra,
        fl,
    )
}

fn url_image(cx: &mut Cx<'_>, url: &str, alt: &str, extra: &[(&str, Value)], fl: &Fl) -> Vec<Item> {
    if urls::scheme(url).as_deref() == Some("https") && url_fits("image", "src", url) {
        let mut attrs = vec![("src", json!(url)), ("alt", json!(cut16(alt, 1000)))];
        attrs.extend_from_slice(extra);
        return vec![Item::Block(node("image", &attrs, Vec::new()))];
    }
    if safe_link(url) {
        cx.lossy("image.http", "an image on a non-https URL became a link");
        let shown = if alt.is_empty() { url } else { alt };
        return vec![text(shown, &fl.with_mark(link_mark(url)))];
    }
    if url.is_empty() {
        return if alt.is_empty() {
            Vec::new()
        } else {
            vec![text(alt, fl)]
        };
    }
    cx.lossy(
        "image.unsafe",
        "an image with an unusable URL became its alt text or a placeholder",
    );
    let shown = if alt.is_empty() {
        urls::removed_image(url)
    } else {
        alt.to_string()
    };
    vec![text(&shown, fl)]
}

fn align(layout: Option<&str>, align: Option<&str>) -> &'static str {
    let find = |v: Option<&str>| {
        v.and_then(|v| LAYOUT_ALIGN.iter().find(|(k, _)| *k == v.trim()))
            .map(|(_, a)| *a)
    };
    find(layout).or_else(|| find(align)).unwrap_or("center")
}

/// `ac:caption` as plain text (formatting inside a caption cannot be kept).
fn caption(cx: &mut Cx<'_>, el: usize) -> Value {
    let Some(c) = cx.dom.child(el, "ac:caption") else {
        return Value::Null;
    };
    let t = super::flow::collapse(&cx.dom.text(c)).trim().to_string();
    if cx.dom.find(c, &|n| !matches!(n, "p" | "br")).is_some() {
        cx.lossy(
            "image.caption",
            "formatting in an image caption was dropped",
        );
    }
    if t.is_empty() {
        Value::Null
    } else {
        json!(cut16(&t, 2000))
    }
}

fn attachment_param(cx: &Cx<'_>, el: usize) -> Option<RefKind> {
    let p = param_el(cx, el, "name")?;
    let t = cx.dom.find(p, &|n| n == "ri:attachment")?;
    attachment_kind(cx, t)
}

/// `view-file` / `viewpdf` / `viewxls` / … → a `file` block.
pub(super) fn view_file(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let Some(kind) = attachment_param(cx, el) else {
        let name = macro_name(cx, el);
        return unknown(cx, el, fl, &name);
    };
    vec![Item::Block(file_att(cx, kind, None))]
}

pub(super) fn multimedia(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let out = view_file(cx, el, fl);
    cx.lossy(
        "multimedia.player",
        "a media player became a file (size and autoplay options dropped)",
    );
    out
}

pub(super) fn widget(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    embed_or_card(cx, el, fl, "url", "widget.card")
}

pub(super) fn iframe(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    embed_or_card(cx, el, fl, "src", "iframe")
}

fn embed_or_card(cx: &mut Cx<'_>, el: usize, fl: &Fl, url_param: &str, note: &str) -> Vec<Item> {
    let url = param(cx, el, url_param).unwrap_or_default();
    let height = int_in(param(cx, el, "height").as_deref(), 120.0, 2000.0);
    let url = urls::as_written_pasted(&url);
    if let Some(out) = url_block(cx, url, height, note) {
        return out;
    }
    if !url.is_empty() {
        return refused_embed(cx, url);
    }
    let name = macro_name(cx, el);
    unknown(cx, el, fl, &name)
}

/// An allow-listed provider → `embed`; another web URL → `linkCard` (+ lossy); else `None`.
fn url_block(cx: &mut Cx<'_>, url: &str, height: Value, note: &str) -> Option<Vec<Item>> {
    if let Some(p) = embed_for(url) {
        return Some(vec![Item::Block(embed_node(p, url, height))]);
    }
    if !card_ok(url) {
        return None;
    }
    cx.lossy(
        note,
        "an embedded page became a link card (provider not allow-listed)",
    );
    Some(vec![Item::Block(node(
        "linkCard",
        &[("url", json!(url))],
        Vec::new(),
    ))])
}

/// An embed whose URL is unusable: a placeholder naming at most the host (never the URL), noted `embed.unsafe`.
fn refused_embed(cx: &mut Cx<'_>, url: &str) -> Vec<Item> {
    cx.lossy(
        "embed.unsafe",
        "an embed with an unusable URL became a placeholder",
    );
    let shown = urls::removed_link(url);
    vec![Item::Block(para(vec![Node::text(&shown, Vec::new())]))]
}

/// A raw HTML `iframe` (pasted content).
pub(super) fn iframe_el(cx: &mut Cx<'_>, el: usize, _fl: &Fl) -> Vec<Item> {
    let url = urls::as_written_pasted(cx.dom.attr(el, "src").unwrap_or("")).to_string();
    match url_block(cx, &url, Value::Null, "iframe") {
        Some(out) => out,
        None if url.is_empty() => Vec::new(),
        None => refused_embed(cx, &url),
    }
}

/// `gallery` → its listed images in order; without a list it cannot be enumerated here.
pub(super) fn gallery(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    cx.lossy("gallery", "a gallery became a sequence of images");
    let include = param(cx, el, "include").unwrap_or_default();
    let files: Vec<&str> = include
        .split(',')
        .map(str::trim)
        .filter(|f| !f.is_empty())
        .take(500)
        .collect();
    if files.is_empty() {
        return fallback(cx, el, fl, "gallery");
    }
    let mut out = Vec::new();
    if let Some(t) = param(cx, el, "title") {
        out.push(Item::Block(para(vec![Node::text(
            &t,
            vec![Mark::new("bold")],
        )])));
    }
    for f in files {
        out.push(Item::Block(image_att(cx, attachment(f, None), "", &[])));
    }
    out
}

/// `drawio` → the PNG preview attachment as an image plus the source attachment as a file.
pub(super) fn drawio(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let display =
        param(cx, el, "diagramDisplayName").map(|n| n.trim_end_matches(".drawio").to_string());
    let Some(name) = param(cx, el, "diagramName").or(display) else {
        return unknown(cx, el, fl, "drawio");
    };
    cx.lossy(
        "drawio",
        "a draw.io diagram became its preview image and source file",
    );
    preview_and_source(cx, el, &name, Some("application/vnd.jgraph.mxfile"))
}

pub(super) fn gliffy(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let Some(name) = param(cx, el, "name").or_else(|| param(cx, el, "displayName")) else {
        return unknown(cx, el, fl, "gliffy");
    };
    cx.lossy(
        "gliffy",
        "a Gliffy diagram became its preview image and source file",
    );
    preview_and_source(cx, el, &name, None)
}

fn preview_and_source(cx: &mut Cx<'_>, el: usize, name: &str, mime: Option<&str>) -> Vec<Item> {
    let width = int_in(param(cx, el, "width").as_deref(), 16.0, 4000.0);
    let image = image_att(
        cx,
        attachment(&format!("{name}.png"), None),
        "",
        &[("width", width)],
    );
    let file = file_att(cx, attachment(name, None), mime);
    vec![Item::Block(image), Item::Block(file)]
}

/// `inc-drawio`: another page's diagram, shown by its preview image.
pub(super) fn inc_drawio(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let Some(name) = param(cx, el, "diagramName") else {
        return unknown(cx, el, fl, "inc-drawio");
    };
    cx.lossy(
        "inc-drawio",
        "a diagram included from another page became its preview image",
    );
    let owner = param(cx, el, "pageId").map(|id| PageKey {
        content_id: Some(id),
        ..PageKey::default()
    });
    vec![Item::Block(image_att(
        cx,
        attachment(&format!("{name}.png"), owner),
        "",
        &[],
    ))]
}

/// `mermaid-cloud` keeps its source in an attachment this converter cannot read: its preview image instead.
pub(super) fn mermaid_cloud(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let Some(name) = param(cx, el, "filename") else {
        return unknown(cx, el, fl, "mermaid-cloud");
    };
    cx.lossy(
        "mermaid-cloud",
        "a Mermaid diagram stored as an attachment became its preview image",
    );
    vec![Item::Block(image_att(
        cx,
        attachment(&format!("{name}.png"), None),
        "",
        &[],
    ))]
}
