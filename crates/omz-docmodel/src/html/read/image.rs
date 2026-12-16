// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Images: pasted `<img>`, `<figure>`, our `figure.os-image` (attrs as `data-*`, natural size on the `<img>`,
//! the pending box's link) and the older `figure[data-type=image]`. A refused `src` leaves its alt text.
use super::blocks::{find, find_by};
use super::flow::{Flow, collapse};
use super::own::{complete, data_attrs, fit};
use super::{Ctx, Reader, foreign};
use crate::attrs;
use crate::html::arena::{Dom, El};
use crate::html::read::Origin;
use crate::html::read::flow::Whitespace;
use crate::html::write::image::pending_label;
use crate::model::Node;
use crate::urls::{as_written_pasted, removed_image};
use serde_json::{Map, Value};
use std::iter;

type Attrs = Map<String, Value>;

/// `<img>`: an image with an http(s) source; a refused source leaves the alt text or a placeholder (noted).
/// Confluence emoticons become emoji.
pub(super) fn image(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    if el.has_class("emoticon") {
        return foreign::emoticon(r, el, ctx, flow);
    }
    let mut attrs = Map::new();
    if let Some(bad) = img_attrs(el, &mut attrs, Origin::Foreign) {
        r.refuse("image", &bad);
        return flow.text(&alt_or(&attrs, &bad), &ctx.marks, Whitespace::Keep);
    }
    let Some(attrs) =
        complete("image", attrs).filter(|a| a.get("src").is_some_and(Value::is_string))
    else {
        return;
    };
    let node = r.node("image", attrs, Vec::new());
    flow.block(node);
}

/// `src`, `alt` and (for foreign images) `width` from an `<img>`, unless the figure's `data-*` already set them;
/// returns the source the rule refused when no other one was usable.
fn img_attrs(img: El<'_>, attrs: &mut Attrs, own: Origin) -> Option<String> {
    let refused = take_src(img, attrs);
    if let Some(alt) = img.attr("alt").filter(|_| !attrs.contains_key("alt")) {
        attrs.insert("alt".into(), fit(alt, 1000).into());
    }
    let width = img
        .attr("width")
        .and_then(|w| w.trim().parse::<u64>().ok())
        .filter(|w| (16..=4000).contains(w));
    if let Some(w) = width.filter(|_| own == Origin::Foreign) {
        attrs.insert("width".into(), w.into());
    }
    refused
}

/// The first of `src`, `data-src` (lazy loaders) the rule allows; else the refused one.
fn take_src(img: El<'_>, attrs: &mut Attrs) -> Option<String> {
    if attrs.contains_key("src") || attrs.contains_key("attachmentId") {
        return None;
    }
    let given: Vec<&str> = [img.attr("src"), img.attr("data-src")]
        .into_iter()
        .flatten()
        .map(as_written_pasted)
        .collect();
    let given: Vec<&str> = given.into_iter().filter(|s| !s.is_empty()).collect();
    match given.iter().find(|s| src_ok(s)) {
        Some(src) => {
            attrs.insert("src".into(), (*src).into());
            None
        }
        None => given.first().map(|s| (*s).to_string()),
    }
}

/// The image `src` rule (`url_ok`), on the URL as written.
fn src_ok(s: &str) -> bool {
    attrs::url_ok_for("image", "src", s)
}

/// The alt text, else a placeholder naming at most the host: the refused URL never becomes text.
fn alt_or(attrs: &Attrs, bad: &str) -> String {
    let alt = attrs
        .get("alt")
        .and_then(Value::as_str)
        .filter(|a| !a.trim().is_empty());
    alt.map_or_else(|| removed_image(bad), String::from)
}

/// Our view's `<img width height>` is the stored natural size (the older `data-type` markup wrote the shown size).
fn natural_size(img: El<'_>, attrs: &mut Attrs) {
    for (attr, key) in [("width", "naturalWidth"), ("height", "naturalHeight")] {
        let v = img.attr(attr).and_then(|v| v.parse::<u64>().ok());
        if let Some(v) = v.filter(|_| !attrs.contains_key(key)) {
            attrs.insert(key.into(), v.into());
        }
    }
}

/// The pending box (`div.os-image-missing.is-pending`): `src` from its link, `alt` from its label unless that is
/// the generated `Image from <host>` (a real alt equal to it rides as `data-alt`).
fn pending(dom: &Dom, el: El<'_>, attrs: &mut Attrs) {
    let Some(boxed) = find_by(dom, el.id, &|e| {
        e.has_class("os-image-missing") && e.has_class("is-pending")
    }) else {
        return;
    };
    let href = find(dom, boxed.id, "a")
        .and_then(|a| a.attr("href"))
        .map(as_written_pasted);
    if let Some(src) =
        href.filter(|_| !attrs.contains_key("src") && !attrs.contains_key("attachmentId"))
    {
        attrs.insert("src".into(), src.into());
    }
    let generated = attrs.get("src").and_then(Value::as_str).map(pending_label);
    let label = boxed
        .attr("aria-label")
        .filter(|l| Some(*l) != generated.as_deref());
    if let Some(alt) = label.filter(|_| !attrs.contains_key("alt")) {
        attrs.insert("alt".into(), fit(alt, 1000).into());
    }
}

/// `<figure>` with an image (ours: `os-image` or `data-type="image"`, attrs as `data-*`), else its content unwrapped.
pub(super) fn figure(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let dom = r.dom;
    let own = el.attr("data-type") == Some("image") || el.has_class("os-image");
    let img = find(dom, el.id, "img");
    if !own && img.is_none() {
        return super::block(r, el, ctx, flow);
    }
    let mut attrs = if own {
        data_attrs(el, "image")
    } else {
        Map::new()
    };
    own_view(dom, el, img, &mut attrs);
    let refused = img
        .and_then(|img| img_attrs(img, &mut attrs, Origin::from(own)))
        .or_else(|| bad_src(&attrs));
    if let Some(bad) = refused.filter(|_| !has_file(&attrs)) {
        return if own {
            refused_figure(r, el, &attrs, &bad, flow);
        } else {
            super::block(r, el, ctx, flow);
        };
    }
    caption(r, el, Origin::from(own), &mut attrs);
    let keep = |a: &Attrs| own || a.get("src").is_some_and(Value::is_string);
    if let Some(attrs) = complete("image", attrs).filter(keep) {
        let node = r.node("image", attrs, Vec::new());
        flow.block(node);
    }
}

/// The `<figcaption>` (as written in ours, whitespace collapsed in pasted figures) unless `data-*` set a caption.
fn caption(r: &mut Reader<'_>, el: El<'_>, own: Origin, attrs: &mut Attrs) {
    let Some(cap) = find(r.dom, el.id, "figcaption").filter(|_| !attrs.contains_key("caption"))
    else {
        return;
    };
    let text = r.raw_text(cap.id);
    let text = if own == Origin::Ours {
        text
    } else {
        collapse(&text).trim().to_string()
    };
    attrs.insert("caption".into(), fit(&text, 2000).into());
}

/// What only our `DocStatic` view (`figure.os-image`) shows: the natural size on its `<img>`, or the pending box.
fn own_view(dom: &Dom, el: El<'_>, img: Option<El<'_>>, attrs: &mut Attrs) {
    if !el.has_class("os-image") {
        return;
    }
    match img {
        Some(img) => natural_size(img, attrs),
        None => pending(dom, el, attrs),
    }
}

/// A `src` from `data-*` or the pending box that the rule refuses.
fn bad_src(attrs: &Attrs) -> Option<String> {
    attrs
        .get("src")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && !src_ok(s))
        .map(String::from)
}

/// An attachment or blob: the image stays (without the refused `src`).
fn has_file(attrs: &Attrs) -> bool {
    ["attachmentId", "blobId"]
        .iter()
        .any(|k| attrs.get(*k).is_some_and(Value::is_string))
}

/// Our figure with a refused source and no file: a paragraph of its alt text (else a placeholder), then its caption.
fn refused_figure(r: &mut Reader<'_>, el: El<'_>, attrs: &Attrs, bad: &str, flow: &mut Flow) {
    r.refuse("image", bad);
    let caption = match attrs.get("caption").and_then(Value::as_str) {
        Some(c) => Some(c.to_string()),
        None => find(r.dom, el.id, "figcaption")
            .map(|c| c.id)
            .map(|id| r.raw_text(id)),
    };
    let texts = iter::once(alt_or(attrs, bad)).chain(caption.filter(|c| !c.is_empty()));
    for text in texts {
        let para = r.node("paragraph", Map::new(), vec![Node::text(&text, Vec::new())]);
        flow.block(para);
    }
}
