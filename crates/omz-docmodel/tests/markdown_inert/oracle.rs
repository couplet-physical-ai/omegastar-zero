// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! A consumer's view of `to_markdown`: pulldown-cmark with raw HTML on (GFM options, no math) must produce only the
//! tags and links the document itself makes; bare `www.`/`scheme://` text (GFM autolinks) only inside its own URLs.
#![expect(
    clippy::string_slice,
    reason = "assertions slice ASCII test strings at known offsets"
)]
use omz_docmodel::{AttrType, Doc, Node, doc_schema, mention_person_id};
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use serde_json::Value;
use std::collections::HashSet;
use std::ops::Range;

/// What the document may make a renderer produce.
pub(crate) struct Allowed {
    tags: HashSet<&'static str>,
    hrefs: HashSet<String>,
    srcs: HashSet<String>,
    urls: Vec<String>,
}

const MARK_TAGS: &[(&str, &str)] = &[
    ("bold", "strong"),
    ("italic", "em"),
    ("strike", "s"),
    ("underline", "u"),
    ("subscript", "sub"),
    ("superscript", "sup"),
    ("highlight", "mark"),
    ("textColor", "span"),
];

/// The writer's own tags for `d`: one per mark kind it holds, `br` for hard breaks, and the empty `u` of its guard.
pub(crate) fn allowed(d: &Doc) -> Allowed {
    let mut a = Allowed {
        tags: HashSet::from(["u"]),
        hrefs: HashSet::new(),
        srcs: HashSet::new(),
        urls: Vec::new(),
    };
    let mut stack = vec![d.root()];
    while let Some(n) = stack.pop() {
        collect(n, &mut a);
        stack.extend(&n.content);
    }
    a
}

fn collect(n: &Node, a: &mut Allowed) {
    for m in &n.marks {
        a.tags.extend(
            MARK_TAGS
                .iter()
                .filter(|(k, _)| *k == m.kind)
                .map(|(_, t)| *t),
        );
        if let Some(href) = m.attrs.get("href").and_then(Value::as_str) {
            a.hrefs.insert(href.to_string());
            a.urls.push(href.to_string());
        }
    }
    if let Some(id) = mention_person_id(n) {
        a.hrefs.insert(format!("person:{id}"));
    }
    if n.kind == "hardBreak" || n.text.as_deref().is_some_and(|t| t.contains(['\n', '\r'])) {
        a.tags.insert("br");
    }
    let spec = doc_schema().node(&n.kind).map(|(_, s)| s);
    for attr in spec
        .iter()
        .flat_map(|s| s.attrs.iter())
        .filter(|x| x.kind == AttrType::Url)
    {
        if let Some(u) = n.attr_str(&attr.name) {
            a.urls.push(u.to_string());
            if n.kind == "image" {
                a.srcs.insert(u.to_string());
            }
        }
    }
}

fn consumer() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_GFM
}

/// `Err` names the first tag, link or bare URL in `md` that the document did not make.
pub(crate) fn inert(md: &str, a: &Allowed) -> Result<(), String> {
    let spans = url_spans(md, &a.urls);
    let mut in_code = false;
    for (ev, r) in Parser::new_ext(md, consumer()).into_offset_iter() {
        in_code = match ev {
            Event::Start(Tag::CodeBlock(_)) => true,
            Event::End(TagEnd::CodeBlock) => false,
            Event::Start(_)
            | Event::End(_)
            | Event::Text(_)
            | Event::Code(_)
            | Event::InlineMath(_)
            | Event::DisplayMath(_)
            | Event::Html(_)
            | Event::InlineHtml(_)
            | Event::FootnoteReference(_)
            | Event::SoftBreak
            | Event::HardBreak
            | Event::Rule
            | Event::TaskListMarker(_) => in_code,
        };
        event(&ev, (md, r), a, (&spans, in_code))?;
    }
    Ok(())
}

fn event(
    ev: &Event<'_>,
    (md, r): (&str, Range<usize>),
    a: &Allowed,
    (spans, in_code): (&[Range<usize>], bool),
) -> Result<(), String> {
    match ev {
        Event::Html(h) | Event::InlineHtml(h) => raw_ok(h, a),
        Event::Start(Tag::Link { dest_url, .. }) => known(&a.hrefs, dest_url, "link"),
        Event::Start(Tag::Image { dest_url, .. }) => known(&a.srcs, dest_url, "image"),
        Event::Text(_) if !in_code => bare_urls(md, r, spans),
        Event::Start(_)
        | Event::End(_)
        | Event::Text(_)
        | Event::Code(_)
        | Event::InlineMath(_)
        | Event::DisplayMath(_)
        | Event::FootnoteReference(_)
        | Event::SoftBreak
        | Event::HardBreak
        | Event::Rule
        | Event::TaskListMarker(_) => Ok(()),
    }
}

fn known(set: &HashSet<String>, url: &str, what: &str) -> Result<(), String> {
    if set.contains(url) {
        Ok(())
    } else {
        Err(format!(
            "{what} to {url:?}, which the document does not hold"
        ))
    }
}

/// Raw HTML passed through: comments that cannot end early, and the writer's own tags only.
fn raw_ok(h: &str, a: &Allowed) -> Result<(), String> {
    let mut rest = h;
    while let Some(i) = rest.find('<') {
        rest = &rest[i..];
        rest = match rest.strip_prefix("<!--") {
            Some(body) => comment(body, h)?,
            None => tag(rest, h, a)?,
        };
    }
    Ok(())
}

/// The text after a comment whose body starts `body`, if it cannot end early.
fn comment<'h>(body: &'h str, h: &str) -> Result<&'h str, String> {
    let end = body
        .find("-->")
        .ok_or_else(|| format!("unterminated comment in {h:?}"))?;
    let inner = &body[..end];
    if inner.starts_with('>') || inner.starts_with("->") || inner.contains("--!>") {
        return Err(format!("comment ends early: {h:?}"));
    }
    Ok(&body[end + 3..])
}

/// The text after the `<` that starts `rest`: past the tag when it is one (it must be the writer's own).
fn tag<'h>(rest: &'h str, h: &str, a: &Allowed) -> Result<&'h str, String> {
    let tagish = rest[1..]
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || matches!(c, '/' | '!' | '?'));
    if !tagish {
        return Ok(&rest[1..]);
    }
    let end = rest
        .find('>')
        .ok_or_else(|| format!("unterminated tag in {h:?}"))?;
    if !own_tag(&rest[..=end], a) {
        return Err(format!("raw tag {:?} in {h:?}", &rest[..=end]));
    }
    Ok(&rest[end + 1..])
}

fn own_tag(tag: &str, a: &Allowed) -> bool {
    let inner = &tag[1..tag.len() - 1];
    let (close, inner) = inner
        .strip_prefix('/')
        .map_or((false, inner), |i| (true, i));
    let (name, attrs) = inner.split_once(' ').unwrap_or((inner, ""));
    let color = |v: &str| {
        let c = v
            .strip_prefix("data-color=\"")
            .and_then(|v| v.strip_suffix('"'));
        c.is_some_and(|c| !c.is_empty() && c.chars().all(|ch| ch.is_ascii_lowercase()))
    };
    let attrs_ok = attrs.is_empty() || (!close && matches!(name, "mark" | "span") && color(attrs));
    a.tags.contains(name) && attrs_ok
}

/// Byte ranges of the document's own URLs where `md` writes them verbatim (bare directive values, destinations).
fn url_spans(md: &str, urls: &[String]) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    for u in urls.iter().filter(|u| !u.is_empty()) {
        out.extend(md.match_indices(u.as_str()).map(|(p, _)| p..p + u.len()));
    }
    out
}

/// GFM's extended autolinks (`www.` after a non-alphanumeric, `letters://`) in text, outside the document's URLs.
fn bare_urls(md: &str, r: Range<usize>, spans: &[Range<usize>]) -> Result<(), String> {
    let slice = md.get(r.clone()).unwrap_or_default();
    for (off, c) in slice.char_indices() {
        let at = r.start + off;
        let before = md[..at].chars().next_back();
        let www = c.eq_ignore_ascii_case(&'w')
            && md
                .get(at..at + 4)
                .is_some_and(|s| s.eq_ignore_ascii_case("www."))
            && before.is_none_or(|b| !b.is_ascii_alphanumeric());
        let scheme = c == ':'
            && md[at..].starts_with("://")
            && before.is_some_and(|b| b.is_ascii_alphabetic());
        if (www || scheme) && !spans.iter().any(|s| s.contains(&at)) {
            let near = &md[md.floor_char_boundary(at.saturating_sub(20))
                ..md.ceil_char_boundary((at + 20).min(md.len()))];
            return Err(format!(
                "bare URL a GFM renderer would link at {at}: {near:?}"
            ));
        }
    }
    Ok(())
}
