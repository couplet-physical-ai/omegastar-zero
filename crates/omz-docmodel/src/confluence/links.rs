// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Links: `a href`, `ac:link` (pages, blog posts, attachments, users, spaces, same-page anchors), wiki URLs.
use super::cx::{Cx, Fl, Item, Target, atom, text};
use super::flow::collapse;
use super::{PageKey, RefKind};
use crate::attrs;
use crate::attrs::Check;
use crate::model::{Mark, Node};
use crate::schema;
use crate::urls;
use serde_json::{Value, json};
use std::str;

type RiHandler = fn(&mut Cx<'_>, usize, usize, &Fl, Option<String>) -> Vec<Item>;

const RI: &[(&str, RiHandler)] = &[
    ("ri:user", mention),
    ("ri:page", page),
    ("ri:blog-post", page),
    ("ri:content-entity", page),
    ("ri:attachment", attachment_link),
    ("ri:space", space_link),
    ("ri:url", url_link),
];

/// Wiki paths that name a page (the importer turns these into page links).
const WIKI_PATHS: &[&str] = &[
    "/wiki/spaces/",
    "/wiki/x/",
    "/wiki/pages/viewpage.action",
    "/wiki/display/",
    "/pages/viewpage.action",
    "/x/",
];

pub(super) fn link_mark(href: &str) -> Mark {
    let mut m = Mark::new("link");
    m.attrs.insert("href".into(), Value::String(href.into()));
    m
}

/// True when `url` is valid as is for `owner.attr` (node or mark) and not on the placeholder host.
pub(super) fn url_fits(owner: &str, attr: &str, url: &str) -> bool {
    let s = schema::schema();
    let spec = s
        .node(owner)
        .and_then(|(_, n)| n.attr(attr))
        .or_else(|| s.mark(owner).and_then(|(_, m)| m.attr(attr)));
    let ok =
        spec.is_some_and(|sp| matches!(attrs::check(sp, Value::String(url.into())), Check::Ok(_)));
    ok && !reserved(url)
}

/// An absolute link URL: a relative one (`/wiki/…`) is relative to Confluence, so it would point into Docs.
pub(super) fn safe_link(url: &str) -> bool {
    urls::scheme(url).is_some() && url_fits("link", "href", url)
}

/// The provider when `url` makes a valid `embed`.
pub(super) fn embed_for(url: &str) -> Option<&'static str> {
    if url_fits("embed", "url", url) {
        urls::embed_provider(url)
    } else {
        None
    }
}

/// True when `url` makes a valid web `linkCard`.
pub(super) fn card_ok(url: &str) -> bool {
    matches!(urls::scheme(url).as_deref(), Some("http" | "https"))
        && url_fits("linkCard", "url", url)
}

/// URLs on `unresolved.invalid` are placeholders; input must never smuggle one in.
pub(super) fn reserved(url: &str) -> bool {
    urls::host(url).is_some_and(|h| h == "unresolved.invalid" || h.ends_with(".unresolved.invalid"))
}

/// `a href`: external link mark, wiki URL ref, same-page anchor ref, smart-link card, or text when unsafe.
pub(super) fn a(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let href = cx
        .dom
        .attr(el, "href")
        .map_or("", urls::as_written_pasted)
        .to_string();
    if href.is_empty() {
        return named_anchor(cx, el, fl);
    }
    let href = on_site(cx, href);
    if let Some(frag) = href.strip_prefix('#') {
        let kind = same_page(cx, &pct_decode(frag));
        return ref_link(cx, el, fl, kind);
    }
    if let Some(url) = wiki_url(&href, &cx.ctx.site_base) {
        return ref_link(cx, el, fl, RefKind::WikiUrl { url });
    }
    if !safe_link(&href) {
        return refused_link(cx, el, fl, &href);
    }
    match cx.dom.attr(el, "data-card-appearance") {
        Some("block") => card(cx, el, fl, &href, Card::Link),
        Some("embed") => card(cx, el, fl, &href, Card::Embed),
        _ => cx.items(el, &fl.with_mark(link_mark(&href))),
    }
}

/// A relative href as the browser resolved it on Confluence: root-relative ones in the page view (storage ones were
/// made absolute by the importer) and page-relative ones against the page's URL (`/wiki/spaces/K/pages/ID/`).
fn on_site(cx: &Cx<'_>, href: String) -> String {
    let site = cx.ctx.site_base.trim().trim_end_matches('/');
    let site = site.strip_suffix("/wiki").unwrap_or(site);
    let absolute = urls::scheme(&href).is_some() || href.starts_with('#') || href.starts_with("//");
    let rooted = href.starts_with('/');
    if site.is_empty() || absolute || (rooted && !cx.in_view) {
        return href;
    }
    if rooted {
        return format!("{site}{href}");
    }
    page_relative(cx, site, &href).unwrap_or(href)
}

/// `href` resolved against the page's URL `{site}/wiki/spaces/<KEY>/pages/<ID>/<title>` (dot segments applied).
fn page_relative(cx: &Cx<'_>, site: &str, href: &str) -> Option<String> {
    let (key, id) = (cx.ctx.space_key.trim(), cx.ctx.content_id.trim());
    if key.is_empty() || id.is_empty() {
        return None;
    }
    let mut segs = vec!["wiki", "spaces", key, "pages", id];
    for s in href.split('/') {
        match s {
            "." => {}
            ".." => drop(segs.pop()),
            s => segs.push(s),
        }
    }
    Some(format!("{site}/{}", segs.join("/")))
}

/// An unusable href: a link keeps its text without the link; a smart-link card or embed shows its title, else a
/// placeholder naming at most the host. The URL never becomes text; notes carry fixed sentences only.
fn refused_link(cx: &mut Cx<'_>, el: usize, fl: &Fl, href: &str) -> Vec<Item> {
    let card = match cx.dom.attr(el, "data-card-appearance") {
        Some("embed") => Some((
            "embed.unsafe",
            "an embed with an unusable URL became its title or a placeholder",
        )),
        Some("block") => Some((
            "card.unsafe",
            "a link card with an unusable URL became its title or a placeholder",
        )),
        _ => None,
    };
    if let Some((name, detail)) = card {
        cx.lossy(name, detail);
        let title = urls::safe_title(&collapse(&cx.dom.text(el)), href);
        return vec![text(&title.unwrap_or_else(|| urls::removed_link(href)), fl)];
    }
    let (name, why) = if urls::scheme(href).is_none() {
        ("link.relative", "relative")
    } else {
        ("link.unsafe", "unsafe")
    };
    cx.lossy(
        name,
        &format!("a link with an {why} URL was dropped (text kept)"),
    );
    cx.items(el, fl)
}

flag! {
    /// How a smart link shows.
    enum Card { Embed, Link }
}

/// A smart-link card: `embed` on an allow-listed provider, else `linkCard`; non-web URLs stay inline links.
fn card(cx: &mut Cx<'_>, el: usize, fl: &Fl, href: &str, embed: Card) -> Vec<Item> {
    if embed == Card::Embed
        && let Some(provider) = embed_for(href)
    {
        return vec![Item::Block(embed_node(provider, href, Value::Null))];
    }
    if card_ok(href) {
        return vec![Item::Block(super::cx::node(
            "linkCard",
            &[("url", json!(href))],
            Vec::new(),
        ))];
    }
    cx.items(el, &fl.with_mark(link_mark(href)))
}

pub(super) fn embed_node(provider: &str, url: &str, height: Value) -> Node {
    super::cx::node(
        "embed",
        &[
            ("provider", json!(provider)),
            ("url", json!(url)),
            ("height", height),
        ],
        Vec::new(),
    )
}

fn named_anchor(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let name = cx
        .dom
        .attr(el, "name")
        .or_else(|| cx.dom.attr(el, "id"))
        .unwrap_or("")
        .trim()
        .to_string();
    let mut out = Vec::new();
    if !name.is_empty() {
        out.push(Item::Target(Target::Anchor(name)));
    }
    out.extend(cx.items(el, fl));
    out
}

/// A link mark whose href is the placeholder of a new ref; the ref text is the link's plain text.
fn ref_link(cx: &mut Cx<'_>, el: usize, fl: &Fl, kind: RefKind) -> Vec<Item> {
    let body = collapse(&cx.dom.text(el));
    let ph = cx.add_ref(kind, "link", "href", Some(body));
    cx.items(el, &fl.with_mark(link_mark(&ph)))
}

/// A reference to an anchor on the page being converted.
pub(super) fn same_page(cx: &Cx<'_>, anchor: &str) -> RefKind {
    let id = cx.ctx.content_id.trim();
    RefKind::Page {
        content_id: (!id.is_empty()).then(|| id.to_string()),
        space_key: None,
        title: None,
        posting_day: None,
        anchor: Some(anchor.to_string()).filter(|a| !a.is_empty()),
        excerpt: None,
        whole_page: false,
    }
}

/// `ac:link`: dispatch on its `ri:` target; no target + `ac:anchor` = a same-page anchor link.
pub(super) fn ac_link(cx: &mut Cx<'_>, el: usize, fl: &Fl) -> Vec<Item> {
    let anchor = cx
        .dom
        .attr(el, "ac:anchor")
        .map(str::trim)
        .filter(|a| !a.is_empty())
        .map(String::from);
    let target = cx.dom.child_prefixed(el, "ri:");
    let handler = target.and_then(|t| {
        RI.iter()
            .find(|(n, _)| *n == cx.dom.name(t))
            .map(|(_, h)| (t, *h))
    });
    if let Some((t, h)) = handler {
        return h(cx, el, t, fl, anchor);
    }
    let Some(a) = anchor else {
        return body(cx, el, fl, "");
    };
    let kind = same_page(cx, &a);
    let ph = cx.add_ref(
        kind,
        "link",
        "href",
        Some(body_text(cx, el))
            .filter(|t| !t.is_empty())
            .or(Some(a.clone())),
    );
    body(cx, el, &fl.with_mark(link_mark(&ph)), &a)
}

/// The link body with `fl`'s marks: `ac:link-body` (rich), `ac:plain-text-link-body`, else `default`.
fn body(cx: &mut Cx<'_>, el: usize, fl: &Fl, default: &str) -> Vec<Item> {
    if let Some(b) = cx.dom.child(el, "ac:link-body") {
        let items = cx.items(b, fl);
        if !items.is_empty() {
            return items;
        }
    }
    let plain = cx
        .dom
        .child(el, "ac:plain-text-link-body")
        .map_or_default(|b| cx.dom.text(b));
    let shown = if plain.trim().is_empty() {
        default
    } else {
        plain.as_str()
    };
    if shown.is_empty() {
        Vec::new()
    } else {
        vec![text(shown, fl)]
    }
}

fn body_text(cx: &Cx<'_>, el: usize) -> String {
    let b = cx
        .dom
        .child(el, "ac:link-body")
        .or_else(|| cx.dom.child(el, "ac:plain-text-link-body"));
    b.map_or_default(|b| collapse(&cx.dom.text(b)).trim().to_string())
}

fn mention(cx: &mut Cx<'_>, el: usize, t: usize, fl: &Fl, _: Option<String>) -> Vec<Item> {
    let kind = user_kind(cx, t);
    let ph = cx.add_ref(kind, "mention", "id", Some(body_text(cx, el)));
    vec![Item::Inline(atom(
        "mention",
        &[("id", json!(ph)), ("label", Value::Null)],
        fl,
    ))]
}

pub(super) fn user_kind(cx: &Cx<'_>, t: usize) -> RefKind {
    let get = |k: &str| {
        cx.dom
            .attr(t, k)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(String::from)
    };
    RefKind::User {
        account_id: get("ri:account-id"),
        userkey: get("ri:userkey"),
        username: get("ri:username"),
    }
}

/// Page link: `pageLink` when the shown text is the title (or empty), else a link mark keeping the custom text.
fn page(cx: &mut Cx<'_>, el: usize, t: usize, fl: &Fl, anchor: Option<String>) -> Vec<Item> {
    let key = page_key(cx, t);
    let shown = body_text(cx, el);
    let custom = !shown.is_empty()
        && key
            .title
            .as_deref()
            .is_none_or(|title| !title.trim().eq_ignore_ascii_case(&shown));
    let kind = page_kind(key.clone(), anchor, None);
    if custom {
        let ph = cx.add_ref(kind, "link", "href", Some(shown));
        return body(cx, el, &fl.with_mark(link_mark(&ph)), "");
    }
    let ph = cx.add_ref(kind, "pageLink", "pageId", key.title);
    vec![Item::Inline(atom(
        "pageLink",
        &[("pageId", json!(ph)), ("targetBlockId", Value::Null)],
        fl,
    ))]
}

pub(super) fn page_kind(key: PageKey, anchor: Option<String>, excerpt: Option<String>) -> RefKind {
    let PageKey {
        content_id,
        space_key,
        title,
        posting_day,
    } = key;
    RefKind::Page {
        content_id,
        space_key,
        title,
        posting_day,
        anchor,
        excerpt,
        whole_page: false,
    }
}

/// The page a `ri:page` / `ri:blog-post` / `ri:content-entity` names; the current space is `None`; a blog
/// post's `posting_day` is kept exactly as written.
pub(super) fn page_key(cx: &Cx<'_>, t: usize) -> PageKey {
    let get = |k: &str| {
        cx.dom
            .attr(t, k)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(String::from)
    };
    let space = get("ri:space-key").filter(|s| *s != cx.ctx.space_key);
    PageKey {
        content_id: get("ri:content-id"),
        space_key: space,
        title: get("ri:content-title"),
        posting_day: cx
            .dom
            .attr(t, "ri:posting-day")
            .filter(|v| !v.trim().is_empty())
            .map(String::from),
    }
}

/// `ri:attachment` → `RefKind::Attachment` (another page's attachment when it holds a page element).
pub(super) fn attachment_kind(cx: &Cx<'_>, t: usize) -> Option<RefKind> {
    let filename = cx
        .dom
        .attr(t, "ri:filename")
        .map(str::trim)
        .filter(|f| !f.is_empty())?
        .to_string();
    let owner = cx.dom.child_prefixed(t, "ri:").map(|p| page_key(cx, p));
    let version_at_save = cx
        .dom
        .attr(t, "ri:version-at-save")
        .and_then(|v| v.trim().parse().ok());
    Some(RefKind::Attachment {
        filename,
        owner,
        version_at_save,
    })
}

fn attachment_link(cx: &mut Cx<'_>, el: usize, t: usize, fl: &Fl, _: Option<String>) -> Vec<Item> {
    let Some(kind) = attachment_kind(cx, t) else {
        return body(cx, el, fl, "");
    };
    let filename = cx
        .dom
        .attr(t, "ri:filename")
        .unwrap_or("")
        .trim()
        .to_string();
    let shown = Some(body_text(cx, el))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| filename.clone());
    let ph = cx.add_ref(kind, "link", "href", Some(shown));
    body(cx, el, &fl.with_mark(link_mark(&ph)), &filename)
}

fn space_link(cx: &mut Cx<'_>, el: usize, t: usize, fl: &Fl, _: Option<String>) -> Vec<Item> {
    let key = cx
        .dom
        .attr(t, "ri:space-key")
        .unwrap_or("")
        .trim()
        .to_string();
    if key.is_empty() {
        return body(cx, el, fl, "");
    }
    let shown = Some(body_text(cx, el))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| key.clone());
    let ph = cx.add_ref(
        RefKind::Space {
            space_key: key.clone(),
        },
        "link",
        "href",
        Some(shown),
    );
    body(cx, el, &fl.with_mark(link_mark(&ph)), &key)
}

fn url_link(cx: &mut Cx<'_>, el: usize, t: usize, fl: &Fl, _: Option<String>) -> Vec<Item> {
    let url = urls::as_written_pasted(cx.dom.attr(t, "ri:value").unwrap_or("")).to_string();
    if !safe_link(&url) {
        if !url.is_empty() {
            cx.lossy(
                "link.unsafe",
                "a link with an unsafe URL was dropped (text kept)",
            );
        }
        return body(cx, el, fl, "");
    }
    body(cx, el, &fl.with_mark(link_mark(&url)), &url)
}

/// The absolute URL when `href` points at a page of the source wiki (`site_base`), absolute or `/wiki/…`.
pub(super) fn wiki_url(href: &str, site_base: &str) -> Option<String> {
    let base = site_base.trim().trim_end_matches('/');
    let base = base.strip_suffix("/wiki").unwrap_or(base);
    let base_host = urls::host(base)?;
    let abs = if href.starts_with("/wiki/") {
        format!("{base}{href}")
    } else {
        href.to_string()
    };
    let rest = abs.split_once("://")?.1;
    let path = rest.find('/').and_then(|i| rest.get(i..)).unwrap_or("");
    let same_host = urls::host(&abs).is_some_and(|h| h == base_host);
    (same_host && WIKI_PATHS.iter().any(|p| path.starts_with(p))).then_some(abs)
}

/// `%XX` decoding (invalid escapes kept literally).
pub(super) fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = b
            .get(i + 1..i + 3)
            .and_then(|h| str::from_utf8(h).ok())
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        match (b.get(i), hex) {
            (Some(b'%'), Some(v)) => {
                out.push(v);
                i += 3;
            }
            (Some(c), _) => {
                out.push(*c);
                i += 1;
            }
            (None, _) => break,
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
