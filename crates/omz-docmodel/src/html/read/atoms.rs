// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Atom nodes (inline atoms and leaf blocks): `data-*` attrs plus what the element's own markup says, both for the
//! `DocStatic` views (`span.os-status > span.os-status-text`, …) and the older `data-type` elements.
use super::blocks::{find, find_by};
use super::flow::{Flow, collapse};
use super::own::{Attrs, complete, data_attrs, fit, kind, link};
use super::{Ctx, Reader};
use crate::attrs;
use crate::html::arena::{Dom, El};
use crate::model::Node;
use crate::urls;
use serde_json::Value;

pub(super) fn block(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let Some(kind) = kind(el) else { return };
    let (kind, attrs) = with_extras(r, el, kind);
    if let Some(url) = refused_url(kind, &attrs) {
        return refused_card(r, el, flow, &url);
    }
    match complete(kind, attrs) {
        Some(attrs) => {
            let node = r.node(kind, attrs, Vec::new());
            flow.block(node);
        }
        None => fallback(r, el, ctx, flow),
    }
}

pub(super) fn inline(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let Some(kind) = kind(el) else { return };
    let (kind, attrs) = with_extras(r, el, kind);
    match complete(kind, attrs) {
        Some(attrs) => {
            let mut node = r.node(kind, attrs, Vec::new());
            node.marks.clone_from(&ctx.marks);
            flow.inline(node);
        }
        None => fallback(r, el, ctx, flow),
    }
}

/// An incomplete atom keeps its text (and its link, when the href is safe).
fn fallback(r: &mut Reader<'_>, el: El<'_>, ctx: &Ctx, flow: &mut Flow) {
    let href = el.attr("href");
    let ctx = if let Some(m) = href.and_then(link) {
        ctx.clone().with_mark(m)
    } else {
        if let Some(h) = href {
            r.refuse("link", h);
        }
        ctx.clone()
    };
    r.walk_children(el.id, &ctx, flow);
}

type Extra = fn(&mut Reader<'_>, El<'_>, &mut Attrs);

const EXTRAS: &[(&str, Extra)] = &[
    ("embed", url_from_link),
    ("linkCard", url_from_link),
    ("file", file_name),
    ("pageLink", page_from_href),
    ("date", date_from_time),
    ("status", status_text),
    ("emoji", emoji),
    ("math", latex_from_text),
    ("mention", mention_label),
];

/// `data-*` attrs plus what the element's own markup says; an embed off the allow-list becomes a link card.
fn with_extras(r: &mut Reader<'_>, el: El<'_>, kind: &'static str) -> (&'static str, Attrs) {
    let mut attrs = data_attrs(el, kind);
    if let Some((_, extra)) = EXTRAS.iter().find(|(k, _)| *k == kind) {
        extra(r, el, &mut attrs);
    }
    let embeddable = attrs
        .get("url")
        .and_then(Value::as_str)
        .and_then(urls::embed_provider);
    match (kind, embeddable) {
        ("embed", Some(p)) => {
            attrs.insert("provider".into(), p.into());
            ("embed", attrs)
        }
        ("embed", None) => ("linkCard", attrs),
        _ => (kind, attrs),
    }
}

fn set_if_missing(attrs: &mut Attrs, key: &str, value: Option<String>) {
    if let Some(v) = value.filter(|_| !attrs.contains_key(key)) {
        attrs.insert(key.into(), Value::String(v));
    }
}

/// The element's own `href`, else the first link inside it (the view's foot link or card).
fn href<'d>(r: &Reader<'d>, el: El<'d>) -> Option<&'d str> {
    el.attr("href").or_else(|| {
        find_by(r.dom, el.id, &|e| e.name == "a" && e.attr("href").is_some())?.attr("href")
    })
}

fn url_from_link(r: &mut Reader<'_>, el: El<'_>, attrs: &mut Attrs) {
    set_if_missing(
        attrs,
        "url",
        href(r, el).map(|h| urls::as_written_pasted(h).to_string()),
    );
}

/// The url of a link card or embed when the schema's rule refuses it.
fn refused_url(kind: &str, attrs: &Attrs) -> Option<String> {
    let url = attrs
        .get("url")
        .and_then(Value::as_str)
        .filter(|_| matches!(kind, "embed" | "linkCard"))?;
    (!attrs::url_ok_for(kind, "url", url)).then(|| url.to_string())
}

/// A card or embed whose URL is refused: a paragraph of its visible title or label, else a placeholder naming at
/// most the host; the URL itself never becomes text.
fn refused_card(r: &mut Reader<'_>, el: El<'_>, flow: &mut Flow, url: &str) {
    r.refuse(
        if el.has_class("os-embed") {
            "embed"
        } else {
            "card"
        },
        url,
    );
    let text = label_of(r.dom, el).and_then(|id| urls::safe_title(&collapse(&r.raw_text(id)), url));
    let text = text.unwrap_or_else(|| urls::removed_link(url));
    let para = r.node(
        "paragraph",
        Attrs::new(),
        vec![Node::text(&text, Vec::new())],
    );
    flow.block(para);
}

/// The element showing a card's title (`span.os-linkcard-title`), an embed's label (the poster's `<b>`) or, for
/// the older `a[data-type]` markup, the link itself.
fn label_of(dom: &Dom, el: El<'_>) -> Option<usize> {
    let embed = el.has_class("os-embed");
    let found = find_by(dom, el.id, &|e| {
        if embed {
            e.name == "b"
        } else {
            e.has_class("os-linkcard-title")
        }
    });
    found.map(|e| e.id).or((el.name == "a").then_some(el.id))
}

/// `data-name`, else `span.os-file-name` ("Untitled file" stands for no name), else the element's text.
fn file_name(r: &mut Reader<'_>, el: El<'_>, attrs: &mut Attrs) {
    if attrs.contains_key("name") {
        return;
    }
    let view = find_by(r.dom, el.id, &|e| e.has_class("os-file-name"));
    let text = r.raw_text(view.unwrap_or(el).id);
    let name = match view {
        Some(_) if text == "Untitled file" => String::new(),
        Some(_) => text,
        None => collapse(&text).trim().to_string(),
    };
    set_if_missing(attrs, "name", Some(fit(&name, 512)));
}

/// A mention's label from its `@Name` text when no `data-label` says it (never the writer's own stand-ins).
fn mention_label(r: &mut Reader<'_>, el: El<'_>, attrs: &mut Attrs) {
    let text = collapse(&r.raw_text(el.id));
    let name = text.trim().trim_start_matches('@').trim();
    let stand_in = matches!(name, "" | "someone" | "unknown user");
    set_if_missing(attrs, "label", (!stand_in).then(|| fit(name, 200)));
}

/// `…/d/<pageId>` deep links.
fn page_from_href(r: &mut Reader<'_>, el: El<'_>, attrs: &mut Attrs) {
    let id = href(r, el)
        .and_then(|h| h.split("/d/").nth(1))
        .map(|rest| rest.chars().take(36).collect());
    set_if_missing(attrs, "pageId", id);
}

/// `datetime` on the element or on its `<time>`.
fn date_from_time(r: &mut Reader<'_>, el: El<'_>, attrs: &mut Attrs) {
    let time = if el.name == "time" {
        Some(el)
    } else {
        find(r.dom, el.id, "time")
    };
    let date = time
        .and_then(|t| t.attr("datetime"))
        .map(|d| d.chars().take(10).collect());
    set_if_missing(attrs, "date", date);
}

/// `data-text`, else the view's text (`is-empty` shows a placeholder, the text is "").
fn status_text(r: &mut Reader<'_>, el: El<'_>, attrs: &mut Attrs) {
    if attrs.contains_key("text") {
        return;
    }
    let text = if el.has_class("is-empty") {
        String::new()
    } else {
        r.raw_text(el.id)
    };
    set_if_missing(attrs, "text", Some(fit(&text, 64)));
}

/// The name from `data-name` or `aria-label`; the emoji is the text unless the view is `is-empty`. Older
/// `data-type` markup showed the `:name:` shortcode instead of a missing character.
fn emoji(r: &mut Reader<'_>, el: El<'_>, attrs: &mut Attrs) {
    set_if_missing(attrs, "name", el.attr("aria-label").map(String::from));
    let text = r.raw_text(el.id);
    let shortcode = attrs
        .get("name")
        .and_then(Value::as_str)
        .map(|n| format!(":{n}:"));
    let legacy_placeholder =
        !el.has_class("os-emoji") && shortcode.as_deref() == Some(text.as_str());
    if !text.is_empty() && !el.has_class("is-empty") && !legacy_placeholder {
        set_if_missing(attrs, "char", Some(text));
    }
}

fn latex_from_text(r: &mut Reader<'_>, el: El<'_>, attrs: &mut Attrs) {
    if !attrs.contains_key("latex") {
        let text = r.raw_text(el.id);
        set_if_missing(attrs, "latex", Some(text));
    }
}
